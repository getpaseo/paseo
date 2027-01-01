# Changelog

## 0.23.3 - 2027-01-01

### Improved

- Organized **Settings** into one section per saved host (renaming **This device** to **This app** and removing the host dropdown), restored host icons on Settings page titles, and aligned title heights and spacing across Settings pages ([#15653](https://github.com/getpaseo/paseo/pull/15653), [#15661](https://github.com/getpaseo/paseo/pull/15661), [#15754](https://github.com/getpaseo/paseo/pull/15754))
- Added live search to **Settings → Shortcuts** by action name, note, section, or key combination, and matched recorded key combinations regardless of modifier order ([#15511](https://github.com/getpaseo/paseo/pull/15511))
- Replaced per-host **Plugins** rows in Settings with a single global **Plugins ↗** entry below Hosts ([#15811](https://github.com/getpaseo/paseo/pull/15811))
- Moved an installed plugin's enable/disable toggle into its row `⋯` menu on single-host setups, added a `disabled` badge and muted styling for disabled plugins, and improved progress states and menu scrolling ([#15815](https://github.com/getpaseo/paseo/pull/15815))
- Added a confirmation dialog before disabling or uninstalling a required plugin that explains it clears the required mark and lets new or reopened agents run without that plugin ([#15343](https://github.com/getpaseo/paseo/pull/15343))

### Fixed

- Fixed **Collapse turns** hiding substantive or back-to-back assistant replies inside the collapsed work summary when brief addenda or follow-up tool calls follow a response ([#15662](https://github.com/getpaseo/paseo/pull/15662))
- Fixed prompts sent to an unloaded chat after a daemon restart being lost if the daemon stopped before chat history finished loading ([#15388](https://github.com/getpaseo/paseo/pull/15388) by [@june-oh](https://github.com/june-oh))
- Fixed a timed-out turn start returning its message to the queue and running the same prompt twice after the provider later acknowledged it ([#15352](https://github.com/getpaseo/paseo/pull/15352) by [@michaelmwu](https://github.com/michaelmwu))
- Fixed queued follow-up messages sent after an agent `/compact` or other slash command being dropped instead of running in their own turn ([#15577](https://github.com/getpaseo/paseo/pull/15577) by [@may1102-1909](https://github.com/may1102-1909))
- Fixed a queued prompt with an unsupported session mode blocking all later queued messages on mode-less providers such as Pi ([#15805](https://github.com/getpaseo/paseo/pull/15805))
- Fixed **Rewind** failing with `Unknown agent` after an idle chat's runtime was collected instead of resuming the saved session ([#15693](https://github.com/getpaseo/paseo/pull/15693) by [@Kyvin-Guan](https://github.com/Kyvin-Guan))
- Fixed images pasted or dropped together with another file losing their stored image data before landing in the draft ([#15667](https://github.com/getpaseo/paseo/pull/15667) by [@is-pan](https://github.com/is-pan))
- Fixed full browser storage preventing new chats from starting on the web client ([#15786](https://github.com/getpaseo/paseo/pull/15786))
- Fixed new **No project** chats ignoring the remembered speed setting on their first turn ([#15644](https://github.com/getpaseo/paseo/pull/15644))
- Fixed mobile screens timing out and cutting off microphone capture during long dictation recordings ([#14528](https://github.com/getpaseo/paseo/pull/14528) by [@p-lorenzo](https://github.com/p-lorenzo))
- Fixed pressing number pad `Enter` cancelling dictation instead of confirming and sending it ([#15796](https://github.com/getpaseo/paseo/pull/15796) by [@june-oh](https://github.com/june-oh))
- Fixed desktop startup reloads evicting **Settings** routes back to a new chat screen while the local daemon initializes ([#15505](https://github.com/getpaseo/paseo/pull/15505))
- Fixed **Refresh files** replacing the entire Files tree with an `ENOENT` error after an expanded folder is deleted outside Paseo ([#15364](https://github.com/getpaseo/paseo/pull/15364) by [@jiuhao47](https://github.com/jiuhao47))
- Fixed sticky diff file headers bouncing off the top edge and misrouting taps as incoming file headers scroll underneath ([#15366](https://github.com/getpaseo/paseo/pull/15366))
- Fixed web and desktop in-chat find failing to match phrases wrapped across line breaks inside a paragraph ([#15761](https://github.com/getpaseo/paseo/pull/15761))
- Fixed raw translation keys appearing in offline attachment errors, browser profile load errors, and screen-reader service status labels ([#15489](https://github.com/getpaseo/paseo/pull/15489) by [@hsc1099](https://github.com/hsc1099), [@may1102-1909](https://github.com/may1102-1909))
- Fixed tooltips failing to appear when hovering menu toolbar buttons on desktop ([#15599](https://github.com/getpaseo/paseo/pull/15599))
- Fixed narrow chat headers misaligning with the docked sidebar top row on iPad and wide touch screens ([#15753](https://github.com/getpaseo/paseo/pull/15753))
- Fixed the released Android sidebar drawer animating at 60 fps instead of matching 120 Hz displays ([#15704](https://github.com/getpaseo/paseo/pull/15704) by [@PYH0809](https://github.com/PYH0809))
- Fixed usage sources disabled under **Usage → Sources** still appearing in **Context Window** ([#15430](https://github.com/getpaseo/paseo/pull/15430) by [@DarWiM](https://github.com/DarWiM))
- Fixed checking usage details on a reopened chat after a daemon restart showing `Unknown agent` ([#15424](https://github.com/getpaseo/paseo/pull/15424))
- Fixed the **Subagents** track marking a child agent as finished and letting **Archive finished** archive it while its own subagents are still running ([#8279](https://github.com/getpaseo/paseo/pull/8279) by [@xilinshancun](https://github.com/xilinshancun))
- Fixed cached workspaces with scripts failing cold cache reads on startup and waiting for a full daemon reload ([#15404](https://github.com/getpaseo/paseo/pull/15404))
- Fixed reloading a Codex agent on a shared app-server losing turn events and leaving the agent stuck as running ([#15326](https://github.com/getpaseo/paseo/pull/15326) by [@june-oh](https://github.com/june-oh))
- Fixed Paseo clearing a Codex chat's archived state when unarchiving fails because the archived rollout file is missing ([#15313](https://github.com/getpaseo/paseo/pull/15313) by [@yurenpai](https://github.com/yurenpai))
- Fixed running `/compact` right after resuming a custom-provider Codex agent falling back to the global default model instead of the agent's model ([#15600](https://github.com/getpaseo/paseo/pull/15600) by [@xilinshancun](https://github.com/xilinshancun))
- Fixed failed Claude query launches reporting a started turn instead of rejecting the prompt so it can be retried ([#15431](https://github.com/getpaseo/paseo/pull/15431) by [@michaelmwu](https://github.com/michaelmwu))
- Fixed agents subscribed to an idle Pi subagent never receiving a finished notice after sending `/compact` ([#15338](https://github.com/getpaseo/paseo/pull/15338) by [@may1102-1909](https://github.com/may1102-1909))
- Fixed steering messages waiting for the whole turn when Oh My Pi (OMP) starts an autonomous turn on its own ([#15762](https://github.com/getpaseo/paseo/pull/15762) by [@may1102-1909](https://github.com/may1102-1909))
- Fixed custom ACP launches ignoring the provider's configured `env.PATH`, appending default `--acp` flags to replacement commands, and skipping missing-command checks on Windows ([#12634](https://github.com/getpaseo/paseo/pull/12634) by [@matchy233](https://github.com/matchy233))
- Fixed CodeBuddy ACP models all sharing one model's thinking levels instead of reading each model's own effort options ([#15609](https://github.com/getpaseo/paseo/pull/15609) by [@rouyiemei](https://github.com/rouyiemei))
- Fixed remote workspace browser tabs on Windows desktop failing with `ERR_SOCKS_CONNECTION_FAILED` due to slow WMI socket-owner checks ([#12631](https://github.com/getpaseo/paseo/pull/12631) by [@matchy233](https://github.com/matchy233))
- Fixed creating a worktree crashing the daemon with `EPIPE` when Git rejects a `.worktreeinclude` path before reading all entries ([#15606](https://github.com/getpaseo/paseo/pull/15606) by [@xilinshancun](https://github.com/xilinshancun))
- Fixed unrelated `pkill -f` commands on older Linux `libuv` hosts accidentally killing the shared process launcher and interrupting all running agents ([#15601](https://github.com/getpaseo/paseo/pull/15601) by [@xilinshancun](https://github.com/xilinshancun))
- Fixed concurrent file explorer saves silently overwriting each other and capped inline file reads at 10 MiB ([#15638](https://github.com/getpaseo/paseo/pull/15638) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed the daemon continuing to spawn Git for remaining untracked files after reaching the 2 MiB diff budget ([#15635](https://github.com/getpaseo/paseo/pull/15635) by [@danberindei](https://github.com/danberindei))
- Fixed workspace archiving warning about unpushed submodule commits for release commits already on the remote under a fetched tag ([#15755](https://github.com/getpaseo/paseo/pull/15755))
- Fixed rejected agent metadata and label updates remaining visible on loaded agents and being persisted by later saves ([#15730](https://github.com/getpaseo/paseo/pull/15730) by [@yurenpai](https://github.com/yurenpai))
- Fixed agent status and rename updates rewriting unchanged SQLite columns and session mappings ([#15625](https://github.com/getpaseo/paseo/pull/15625) by [@yurenpai](https://github.com/yurenpai))
- Fixed `@getpaseo/protocol` and `@getpaseo/client` stripping daemon-emitted pull request fields (`headSha`, `projectPath`, `forgeSpecific`, and check run/workflow IDs) from workspace descriptors ([#15784](https://github.com/getpaseo/paseo/pull/15784) by [@JemmyIndex](https://github.com/JemmyIndex))
- Fixed server plugins being unable to create **No project** workspaces or access their agents ([#14087](https://github.com/getpaseo/paseo/pull/14087))
- Fixed plugin RPCs and subscriptions opening a daemon session even when the handler never uses `context.paseo` ([#15647](https://github.com/getpaseo/paseo/pull/15647) by [@tomgrin10](https://github.com/tomgrin10))
- Fixed searching the Plugins gallery in a non-English UI failing to match English plugin names and descriptions ([#15660](https://github.com/getpaseo/paseo/pull/15660) by [@june-oh](https://github.com/june-oh))
- Fixed `paseo permit ls` truncating request IDs and updated `paseo permit allow` to require `<req_id>` or `--all` instead of approving every pending request when omitted ([#15736](https://github.com/getpaseo/paseo/pull/15736) by [@dwaxe](https://github.com/dwaxe))
- Fixed `paseo access invite` printing no direct link when the daemon listens on loopback first or uses Tailscale alongside `0.0.0.0` ([#15658](https://github.com/getpaseo/paseo/pull/15658) by [@rodylog](https://github.com/rodylog))
- Fixed `paseo schedule inspect` and `paseo schedule logs` reporting `Schedule not found` for existing-agent schedules ([#15675](https://github.com/getpaseo/paseo/pull/15675) by [@BigBoyDevBox](https://github.com/BigBoyDevBox))

## 0.23.2 - 2026-12-30

### Fixed

- Fixed the daemon failing to start after a clean `pnpm` install by declaring `@noble/curves` directly in `@getpaseo/server` ([#15563](https://github.com/getpaseo/paseo/pull/15563) by [@nathanmcnulty](https://github.com/nathanmcnulty))

> **Try the native desktop app (GPUI)**
>
> An experimental native Paseo desktop app running on GPUI instead of Electron is now available for macOS (Apple Silicon) and Linux. [Download the latest Nightly](https://paseo.sh/download#native) and send feedback on [Discord](https://discord.gg/jz8T2uahpH) or [GitHub](https://github.com/getpaseo/paseo/issues).
>
> The standard Electron desktop app continues to work as normal.

## 0.23.1 - 2026-12-29

### Fixed

- Fixed listing, paging, and searching archived agents reading every stored record and pausing the daemon on hosts with thousands of archived agents ([#15535](https://github.com/getpaseo/paseo/pull/15535), [#15544](https://github.com/getpaseo/paseo/pull/15544), [#15554](https://github.com/getpaseo/paseo/pull/15554))
- Fixed the **Updating messages** banner staying stuck for 65 seconds after opening a cached chat that is more than one page behind ([#15509](https://github.com/getpaseo/paseo/pull/15509), [#15570](https://github.com/getpaseo/paseo/pull/15570) by [@june-oh](https://github.com/june-oh))
- Fixed separate Codex user seats in the same ChatGPT Team, Business, or Enterprise workspace merging into a single usage card (existing Codex usage card visibility and order preferences reset once) ([#15519](https://github.com/getpaseo/paseo/pull/15519) by [@HoangNguyen0403](https://github.com/HoangNguyen0403))
- Normalized `null` optional fields in edited workspace records so they load cleanly without failing validation ([#15517](https://github.com/getpaseo/paseo/pull/15517))

> **Try the native desktop app (GPUI)**
>
> An experimental native Paseo desktop app running on GPUI instead of Electron is now available for macOS (Apple Silicon) and Linux. [Download the latest Nightly](https://paseo.sh/download#native) and send feedback on [Discord](https://discord.gg/jz8T2uahpH) or [GitHub](https://github.com/getpaseo/paseo/issues).
>
> The standard Electron desktop app continues to work as normal.

## 0.23.0 - 2026-12-28

> **Try the native desktop app (GPUI)**
>
> An experimental native Paseo desktop app running on GPUI instead of Electron is now available for macOS (Apple Silicon) and Linux. [Download the latest Nightly](https://paseo.sh/download#native) and send feedback on [Discord](https://discord.gg/jz8T2uahpH) or [GitHub](https://github.com/getpaseo/paseo/issues).
>
> The standard Electron desktop app continues to work as normal.

- **Multiplayer hosts (Experimental):** Share a daemon with your team via invite links, owner and collaborator roles, avatars, and named prompts so everyone sees who asked what. ([#13803](https://github.com/getpaseo/paseo/pull/13803), [#13998](https://github.com/getpaseo/paseo/pull/13998), [#14006](https://github.com/getpaseo/paseo/pull/14006), [#14009](https://github.com/getpaseo/paseo/pull/14009), [#14023](https://github.com/getpaseo/paseo/pull/14023), [#14039](https://github.com/getpaseo/paseo/pull/14039), [#14152](https://github.com/getpaseo/paseo/pull/14152), [#14164](https://github.com/getpaseo/paseo/pull/14164), [#14433](https://github.com/getpaseo/paseo/pull/14433), [#14562](https://github.com/getpaseo/paseo/pull/14562), [#14607](https://github.com/getpaseo/paseo/pull/14607), [#14807](https://github.com/getpaseo/paseo/pull/14807), [#14818](https://github.com/getpaseo/paseo/pull/14818), [#14926](https://github.com/getpaseo/paseo/pull/14926), [#15121](https://github.com/getpaseo/paseo/pull/15121))
- **Multiple accounts per provider:** Run work and personal Claude or Codex accounts side by side on one host with separate usage cards, custom environments, and drag-to-reorder priority. ([#13418](https://github.com/getpaseo/paseo/pull/13418), [#14017](https://github.com/getpaseo/paseo/pull/14017), [#14033](https://github.com/getpaseo/paseo/pull/14033), [#14474](https://github.com/getpaseo/paseo/pull/14474), [#14496](https://github.com/getpaseo/paseo/pull/14496), [#14531](https://github.com/getpaseo/paseo/pull/14531), [#14592](https://github.com/getpaseo/paseo/pull/14592), [#14621](https://github.com/getpaseo/paseo/pull/14621), [#14625](https://github.com/getpaseo/paseo/pull/14625), [#14768](https://github.com/getpaseo/paseo/pull/14768), [#14898](https://github.com/getpaseo/paseo/pull/14898), [#14914](https://github.com/getpaseo/paseo/pull/14914), [#14924](https://github.com/getpaseo/paseo/pull/14924), [#14943](https://github.com/getpaseo/paseo/pull/14943), [#15093](https://github.com/getpaseo/paseo/pull/15093))
- **SQLite daemon and instant large chats:** Daemon state now lives in SQLite for faster startup and search, and paged timelines open massive chats in milliseconds without stalling mobile or daemon memory. ([#14442](https://github.com/getpaseo/paseo/pull/14442), [#14467](https://github.com/getpaseo/paseo/pull/14467), [#14477](https://github.com/getpaseo/paseo/pull/14477), [#14486](https://github.com/getpaseo/paseo/pull/14486), [#14520](https://github.com/getpaseo/paseo/pull/14520), [#14707](https://github.com/getpaseo/paseo/pull/14707), [#14970](https://github.com/getpaseo/paseo/pull/14970), [#15066](https://github.com/getpaseo/paseo/pull/15066), [#15081](https://github.com/getpaseo/paseo/pull/15081) by [@terayang](https://github.com/terayang), [@Kh05ifr4nD](https://github.com/Kh05ifr4nD))
- **Instant terminals on `libghostty-vt`:** Terminals now run on `libghostty-vt`, open immediately while buffering early keystrokes during shell boot, and stay mounted across brief disconnects. ([#14052](https://github.com/getpaseo/paseo/pull/14052), [#14078](https://github.com/getpaseo/paseo/pull/14078), [#14981](https://github.com/getpaseo/paseo/pull/14981), [#14997](https://github.com/getpaseo/paseo/pull/14997), [#15044](https://github.com/getpaseo/paseo/pull/15044))
- **Expanded Git actions and logs:** Run Fetch, Sync, Pull (Rebase), Force Push, and Commit & Push directly from Paseo, with multi-remote background fetch and full Git logs on errors. ([#15299](https://github.com/getpaseo/paseo/pull/15299), [#15309](https://github.com/getpaseo/paseo/pull/15309), [#15317](https://github.com/getpaseo/paseo/pull/15317) by [@KiritoXDone](https://github.com/KiritoXDone))
- **Live Relay controls and custom relays:** Toggle Relay on or off with live connection status, and point any host at a self-hosted relay from the app or CLI. ([#15199](https://github.com/getpaseo/paseo/pull/15199), [#15210](https://github.com/getpaseo/paseo/pull/15210), [#15226](https://github.com/getpaseo/paseo/pull/15226), [#15256](https://github.com/getpaseo/paseo/pull/15256))
- **Reliable offline-first dictation:** Dictation records locally so you can start offline, switch chats while it transcribes, auto-mute desktop audio while speaking, and save failed recordings as `.wav`. ([#13376](https://github.com/getpaseo/paseo/pull/13376), [#14989](https://github.com/getpaseo/paseo/pull/14989), [#14999](https://github.com/getpaseo/paseo/pull/14999), [#15035](https://github.com/getpaseo/paseo/pull/15035), [#15092](https://github.com/getpaseo/paseo/pull/15092), [#15106](https://github.com/getpaseo/paseo/pull/15106), [#15171](https://github.com/getpaseo/paseo/pull/15171) by [@tomgrin10](https://github.com/tomgrin10))
- **Rich-text composer pills:** Insert `@` files, skills, and commands as tinted inline pills in the web and desktop composer and sent prompts. ([#13971](https://github.com/getpaseo/paseo/pull/13971), [#13976](https://github.com/getpaseo/paseo/pull/13976), [#14716](https://github.com/getpaseo/paseo/pull/14716), [#14809](https://github.com/getpaseo/paseo/pull/14809))
- **Faster syntax highlighting everywhere:** Code blocks and diffs now highlight 190 languages on a faster WASM engine on desktop and web, and render natively on iOS and Android. ([#14082](https://github.com/getpaseo/paseo/pull/14082), [#14093](https://github.com/getpaseo/paseo/pull/14093))
- **Smoother mobile and iOS Liquid Glass:** Workspace switches, diff scrolling, and reconnects stay fluid without blank flashes, while iOS adds native SF Symbols, Liquid Glass pills, and folded iPhone Duo layouts. ([#14314](https://github.com/getpaseo/paseo/pull/14314), [#14337](https://github.com/getpaseo/paseo/pull/14337), [#15001](https://github.com/getpaseo/paseo/pull/15001), [#15016](https://github.com/getpaseo/paseo/pull/15016), [#15030](https://github.com/getpaseo/paseo/pull/15030), [#15052](https://github.com/getpaseo/paseo/pull/15052), [#15196](https://github.com/getpaseo/paseo/pull/15196), [#15308](https://github.com/getpaseo/paseo/pull/15308) by [@As-ra-i](https://github.com/As-ra-i))
- **One Plugins screen across all hosts:** Install, update, and configure plugins across every connected host from one screen, plus new SDK hooks for custom code-block renderers and inline Markdown matchers. ([#14610](https://github.com/getpaseo/paseo/pull/14610), [#14826](https://github.com/getpaseo/paseo/pull/14826), [#14834](https://github.com/getpaseo/paseo/pull/14834), [#14844](https://github.com/getpaseo/paseo/pull/14844), [#14870](https://github.com/getpaseo/paseo/pull/14870), [#14891](https://github.com/getpaseo/paseo/pull/14891), [#14900](https://github.com/getpaseo/paseo/pull/14900))

### Breaking

- Retired official `api.openai.com` text-to-speech (`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`) and moved official OpenAI speech-to-text to `gpt-transcribe`; Voice mode **Speaking** now requires an **OpenAI-compatible** Base URL ([#15037](https://github.com/getpaseo/paseo/pull/15037), [#15050](https://github.com/getpaseo/paseo/pull/15050), [#15074](https://github.com/getpaseo/paseo/pull/15074))
- Stopped custom speech endpoints from inheriting host `OPENAI_*` environment variables ([#15037](https://github.com/getpaseo/paseo/pull/15037))
- Removed the `@xterm/headless` terminal fallback and `PASEO_TERMINAL_VT_ENGINE=xterm` override now that `libghostty-vt` is the sole engine ([#15098](https://github.com/getpaseo/paseo/pull/15098))

### Security

- Scoped mobile push notifications per account so shared hosts only notify people with access to that agent (open Paseo once after upgrading a shared or protected host to resume push) ([#15298](https://github.com/getpaseo/paseo/pull/15298))
- Required fresh device approval whenever a host serves modified plugin app code ([#14819](https://github.com/getpaseo/paseo/pull/14819), [#14822](https://github.com/getpaseo/paseo/pull/14822), [#14833](https://github.com/getpaseo/paseo/pull/14833))
- Required `daemon.manage` by default for plugin RPCs and subscriptions on protected hosts, with caller-scoped access and audit hooks ([#14203](https://github.com/getpaseo/paseo/pull/14203), [#15241](https://github.com/getpaseo/paseo/pull/15241))
- Added pluggable access authenticators, admission hooks, and daemon-enforced per-session workspace scoping ([#14224](https://github.com/getpaseo/paseo/pull/14224), [#14231](https://github.com/getpaseo/paseo/pull/14231))
- Enforced expiration on saved device sign-ins ([#15306](https://github.com/getpaseo/paseo/pull/15306))
- Blocked scoped sessions from reading usage for agents outside their scope ([#14930](https://github.com/getpaseo/paseo/pull/14930))
- Stopped repeated wrong-password attempts from locking out valid devices on the same host ([#15083](https://github.com/getpaseo/paseo/pull/15083))

### Added

- Added taking photos directly from the composer attachment menu on iOS and Android ([#10005](https://github.com/getpaseo/paseo/pull/10005) by [@teolzr](https://github.com/teolzr))
- Added saving failed dictation recordings as `.wav` files ([#13376](https://github.com/getpaseo/paseo/pull/13376) by [@tomgrin10](https://github.com/tomgrin10))
- Added automatic desktop audio muting while dictating on macOS and Linux ([#14989](https://github.com/getpaseo/paseo/pull/14989), [#14999](https://github.com/getpaseo/paseo/pull/14999), [#15058](https://github.com/getpaseo/paseo/pull/15058), [#15190](https://github.com/getpaseo/paseo/pull/15190))
- Added uploads over 50 MB on direct and Tailscale connections (relay stays capped at 50 MB) ([#14594](https://github.com/getpaseo/paseo/pull/14594))
- Added a keyboard shortcut to maximize and restore the focused split pane ([#14585](https://github.com/getpaseo/paseo/pull/14585))
- Added custom model and voice ID inputs plus keyless controls for OpenAI-compatible speech endpoints ([#15074](https://github.com/getpaseo/paseo/pull/15074))
- Added live Claude Code model and effort-level discovery that updates when the CLI or settings change ([#14430](https://github.com/getpaseo/paseo/pull/14430), [#14456](https://github.com/getpaseo/paseo/pull/14456), [#14488](https://github.com/getpaseo/paseo/pull/14488))
- Added Antigravity CLI update checks and in-app `agy update`, and switched usage tracking to `agy usage` ([#15213](https://github.com/getpaseo/paseo/pull/15213), [#15225](https://github.com/getpaseo/paseo/pull/15225))
- Added switching a chat's provider without sending a prompt via the SDK and daemon API ([#15200](https://github.com/getpaseo/paseo/pull/15200))
- Added an opt-in `daemon.defaultSystemPrompt` setting so agents know they are running in Paseo ([#15320](https://github.com/getpaseo/paseo/pull/15320))
- Added a Paseo install guide on the welcome screen ([#14622](https://github.com/getpaseo/paseo/pull/14622))
- Added dismissible composer error banners ([#14608](https://github.com/getpaseo/paseo/pull/14608))
- Added provider icons and model names to `Create agent` rows ([#14694](https://github.com/getpaseo/paseo/pull/14694), [#14772](https://github.com/getpaseo/paseo/pull/14772))
- Added typed outputs for all 23 browser tools and inline `browser_screenshot` images in Pi codemode ([#14163](https://github.com/getpaseo/paseo/pull/14163), [#14180](https://github.com/getpaseo/paseo/pull/14180), [#14192](https://github.com/getpaseo/paseo/pull/14192))
- Added OS notifications, dictation, Markdown text selection, split panes, OS file drag-and-drop, clipboard image paste, virtualized diffs, and right-click menus to the experimental GPUI desktop client ([#13990](https://github.com/getpaseo/paseo/pull/13990), [#14051](https://github.com/getpaseo/paseo/pull/14051), [#14055](https://github.com/getpaseo/paseo/pull/14055), [#14133](https://github.com/getpaseo/paseo/pull/14133), [#14154](https://github.com/getpaseo/paseo/pull/14154), [#14156](https://github.com/getpaseo/paseo/pull/14156), [#14350](https://github.com/getpaseo/paseo/pull/14350), [#14422](https://github.com/getpaseo/paseo/pull/14422), [#14476](https://github.com/getpaseo/paseo/pull/14476))

### Improved

- Showed Providers, Projects, and Agent Profiles side by side with their detail views on wide screens ([#14901](https://github.com/getpaseo/paseo/pull/14901), [#14911](https://github.com/getpaseo/paseo/pull/14911), [#14959](https://github.com/getpaseo/paseo/pull/14959), [#15015](https://github.com/getpaseo/paseo/pull/15015))
- Unified drag-and-drop across file drops, workspace tabs, split panes, Settings lists, and sidebar reordering ([#15027](https://github.com/getpaseo/paseo/pull/15027), [#15045](https://github.com/getpaseo/paseo/pull/15045), [#15065](https://github.com/getpaseo/paseo/pull/15065), [#15086](https://github.com/getpaseo/paseo/pull/15086), [#15111](https://github.com/getpaseo/paseo/pull/15111), [#15116](https://github.com/getpaseo/paseo/pull/15116), [#15193](https://github.com/getpaseo/paseo/pull/15193), [#15209](https://github.com/getpaseo/paseo/pull/15209))
- Cached modes, controls, and slash commands for asleep chats so idle chats open immediately without waking the provider ([#14306](https://github.com/getpaseo/paseo/pull/14306), [#14323](https://github.com/getpaseo/paseo/pull/14323), [#14327](https://github.com/getpaseo/paseo/pull/14327), [#14330](https://github.com/getpaseo/paseo/pull/14330), [#14341](https://github.com/getpaseo/paseo/pull/14341))
- Kept terminals, schedules, heartbeats, usage, labels, search, and settings visible across brief host disconnects instead of flashing loading states ([#14968](https://github.com/getpaseo/paseo/pull/14968), [#14993](https://github.com/getpaseo/paseo/pull/14993), [#15030](https://github.com/getpaseo/paseo/pull/15030), [#15052](https://github.com/getpaseo/paseo/pull/15052), [#15084](https://github.com/getpaseo/paseo/pull/15084), [#15095](https://github.com/getpaseo/paseo/pull/15095), [#15101](https://github.com/getpaseo/paseo/pull/15101), [#15113](https://github.com/getpaseo/paseo/pull/15113), [#15114](https://github.com/getpaseo/paseo/pull/15114), [#15122](https://github.com/getpaseo/paseo/pull/15122))
- Sped up daemon startup and heavy workspaces by loading plugins in parallel, precompiling built-in plugins, keeping the shared OpenCode server warm, and bounding directory scans ([#14427](https://github.com/getpaseo/paseo/pull/14427), [#14443](https://github.com/getpaseo/paseo/pull/14443), [#14447](https://github.com/getpaseo/paseo/pull/14447), [#14454](https://github.com/getpaseo/paseo/pull/14454), [#14475](https://github.com/getpaseo/paseo/pull/14475), [#14479](https://github.com/getpaseo/paseo/pull/14479), [#14480](https://github.com/getpaseo/paseo/pull/14480), [#14481](https://github.com/getpaseo/paseo/pull/14481), [#14484](https://github.com/getpaseo/paseo/pull/14484))
- Sped up phone workspace switches, drawer slides, chat scrolling, and diff scrolling across iOS and Android ([#14296](https://github.com/getpaseo/paseo/pull/14296), [#14298](https://github.com/getpaseo/paseo/pull/14298), [#14314](https://github.com/getpaseo/paseo/pull/14314), [#14315](https://github.com/getpaseo/paseo/pull/14315), [#14316](https://github.com/getpaseo/paseo/pull/14316), [#14317](https://github.com/getpaseo/paseo/pull/14317), [#14328](https://github.com/getpaseo/paseo/pull/14328), [#14337](https://github.com/getpaseo/paseo/pull/14337), [#14339](https://github.com/getpaseo/paseo/pull/14339), [#14357](https://github.com/getpaseo/paseo/pull/14357), [#14397](https://github.com/getpaseo/paseo/pull/14397), [#14423](https://github.com/getpaseo/paseo/pull/14423), [#14449](https://github.com/getpaseo/paseo/pull/14449), [#14508](https://github.com/getpaseo/paseo/pull/14508), [#14542](https://github.com/getpaseo/paseo/pull/14542), [#14595](https://github.com/getpaseo/paseo/pull/14595), [#14604](https://github.com/getpaseo/paseo/pull/14604), [#14831](https://github.com/getpaseo/paseo/pull/14831), [#14888](https://github.com/getpaseo/paseo/pull/14888), [#15051](https://github.com/getpaseo/paseo/pull/15051), [#15068](https://github.com/getpaseo/paseo/pull/15068), [#15090](https://github.com/getpaseo/paseo/pull/15090), [#15161](https://github.com/getpaseo/paseo/pull/15161), [#15163](https://github.com/getpaseo/paseo/pull/15163), [#15166](https://github.com/getpaseo/paseo/pull/15166), [#15178](https://github.com/getpaseo/paseo/pull/15178), [#15180](https://github.com/getpaseo/paseo/pull/15180), [#15187](https://github.com/getpaseo/paseo/pull/15187), [#15188](https://github.com/getpaseo/paseo/pull/15188), [#15308](https://github.com/getpaseo/paseo/pull/15308))
- Sped up diff scrolling, sidebar drags, split workspace restore, directory search, relay encryption, and Claude, OpenCode, ACP, and Pi transcript parsing ([#10493](https://github.com/getpaseo/paseo/pull/10493), [#10495](https://github.com/getpaseo/paseo/pull/10495), [#10664](https://github.com/getpaseo/paseo/pull/10664), [#10668](https://github.com/getpaseo/paseo/pull/10668), [#12496](https://github.com/getpaseo/paseo/pull/12496), [#12498](https://github.com/getpaseo/paseo/pull/12498), [#12501](https://github.com/getpaseo/paseo/pull/12501), [#12516](https://github.com/getpaseo/paseo/pull/12516), [#12519](https://github.com/getpaseo/paseo/pull/12519), [#12528](https://github.com/getpaseo/paseo/pull/12528), [#12530](https://github.com/getpaseo/paseo/pull/12530), [#12535](https://github.com/getpaseo/paseo/pull/12535), [#12537](https://github.com/getpaseo/paseo/pull/12537), [#12538](https://github.com/getpaseo/paseo/pull/12538), [#12541](https://github.com/getpaseo/paseo/pull/12541), [#12545](https://github.com/getpaseo/paseo/pull/12545), [#12547](https://github.com/getpaseo/paseo/pull/12547), [#12548](https://github.com/getpaseo/paseo/pull/12548), [#12554](https://github.com/getpaseo/paseo/pull/12554), [#12557](https://github.com/getpaseo/paseo/pull/12557), [#12559](https://github.com/getpaseo/paseo/pull/12559), [#12589](https://github.com/getpaseo/paseo/pull/12589), [#12596](https://github.com/getpaseo/paseo/pull/12596), [#13823](https://github.com/getpaseo/paseo/pull/13823), [#14024](https://github.com/getpaseo/paseo/pull/14024), [#14676](https://github.com/getpaseo/paseo/pull/14676), [#14677](https://github.com/getpaseo/paseo/pull/14677), [#14796](https://github.com/getpaseo/paseo/pull/14796), [#14797](https://github.com/getpaseo/paseo/pull/14797), [#14799](https://github.com/getpaseo/paseo/pull/14799), [#14956](https://github.com/getpaseo/paseo/pull/14956), [#14961](https://github.com/getpaseo/paseo/pull/14961), [#15141](https://github.com/getpaseo/paseo/pull/15141), [#15148](https://github.com/getpaseo/paseo/pull/15148) by [@maci0](https://github.com/maci0), [@KiritoXDone](https://github.com/KiritoXDone))
- Evicted old hidden chat transcripts to keep long-session memory bounded ([#14441](https://github.com/getpaseo/paseo/pull/14441))
- Connected the desktop app to its built-in daemon immediately on startup instead of waiting for a 2-second retry ([#15324](https://github.com/getpaseo/paseo/pull/15324))
- Paged `paseo logs --tail`, `--since`, and `--follow` instead of downloading full chat histories ([#15198](https://github.com/getpaseo/paseo/pull/15198), [#15250](https://github.com/getpaseo/paseo/pull/15250))
- Kept `0.23.0` clients forward-compatible with newer host sign-in flows ([#15307](https://github.com/getpaseo/paseo/pull/15307))

### Changed

- Changed the primary **New terminal** shortcut to `Cmd+J` / `Ctrl+J` (keeping ``Ctrl+` `` and ``Ctrl+Shift+` `` as aliases) ([#15157](https://github.com/getpaseo/paseo/pull/15157))
- Replaced **Pull and push** with **Sync** in the Git menu and removed **Archive** from it ([#15317](https://github.com/getpaseo/paseo/pull/15317))
- Defaulted the **System** theme on dark OSes to Pure Black for new installs ([#14852](https://github.com/getpaseo/paseo/pull/14852))
- Unified access wording around **Accounts** and **Sign-in** across the app, CLI, and server ([#15136](https://github.com/getpaseo/paseo/pull/15136), [#15201](https://github.com/getpaseo/paseo/pull/15201))
- Treated blank `PASEO_HOME` values as unset (`~/.paseo`) ([#14490](https://github.com/getpaseo/paseo/pull/14490))

### Plugins

- Added `addCodeBlockRenderer` (with `closed` and `messagePhase`) for custom fenced Markdown code blocks ([#14870](https://github.com/getpaseo/paseo/pull/14870), [#15302](https://github.com/getpaseo/paseo/pull/15302) by [@GeorgeR](https://github.com/GeorgeR))
- Added `addMarkdownMatcher` for custom inline links and patterns in chat Markdown ([#14853](https://github.com/getpaseo/paseo/pull/14853), [#14886](https://github.com/getpaseo/paseo/pull/14886), [#14891](https://github.com/getpaseo/paseo/pull/14891))
- Added a plugin data directory, host identity, async startup lifecycle, and shared authentication sources for server plugins and plugin providers ([#13418](https://github.com/getpaseo/paseo/pull/13418), [#14455](https://github.com/getpaseo/paseo/pull/14455))
- Added `navigation` (`openAgent`, `openWorkspace`, `openBrowser`) across plugin UI surfaces ([#11787](https://github.com/getpaseo/paseo/pull/11787) by [@tomgrin10](https://github.com/tomgrin10))
- Expanded `@getpaseo/client` and plugin SDK coverage across agents, subagents, terminals, workspaces, schedules, projects, session import, `usage.list()`, `paseo.access`, and `PluginTheme.appearance` ([#14175](https://github.com/getpaseo/paseo/pull/14175), [#14896](https://github.com/getpaseo/paseo/pull/14896), [#14899](https://github.com/getpaseo/paseo/pull/14899), [#14900](https://github.com/getpaseo/paseo/pull/14900), [#14906](https://github.com/getpaseo/paseo/pull/14906), [#14908](https://github.com/getpaseo/paseo/pull/14908), [#14918](https://github.com/getpaseo/paseo/pull/14918), [#14925](https://github.com/getpaseo/paseo/pull/14925), [#14931](https://github.com/getpaseo/paseo/pull/14931), [#14954](https://github.com/getpaseo/paseo/pull/14954), [#14963](https://github.com/getpaseo/paseo/pull/14963), [#14967](https://github.com/getpaseo/paseo/pull/14967), [#14978](https://github.com/getpaseo/paseo/pull/14978))
- Made custom providers extending built-in or plugin providers inherit their icons and host capabilities ([#13153](https://github.com/getpaseo/paseo/pull/13153) by [@chanhopk](https://github.com/chanhopk))
- Fixed plugin screens losing their model list after reconnecting to a host ([#14589](https://github.com/getpaseo/paseo/pull/14589) by [@is-pan](https://github.com/is-pan))
- Fixed pressing a plugin button opening menus on every mounted copy of that button ([#10131](https://github.com/getpaseo/paseo/pull/10131) by [@ttquoccuong](https://github.com/ttquoccuong), [@JasprW](https://github.com/JasprW))
- Fixed consecutive plugin tool rows leaving a gap instead of stacking ([#14879](https://github.com/getpaseo/paseo/pull/14879) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed interactive Markdown code block renderers unmounting on updates, splitting lists, or mis-decoding labels ([#15294](https://github.com/getpaseo/paseo/pull/15294), [#15295](https://github.com/getpaseo/paseo/pull/15295) by [@GeorgeR](https://github.com/GeorgeR))
- Fixed collaborators getting an unauthorized error on the Plugins screen ([#14731](https://github.com/getpaseo/paseo/pull/14731))
- Fixed plugin timeline projections dropping user images, prompt authors, or provider switches ([#14866](https://github.com/getpaseo/paseo/pull/14866))

### Fixed

- Fixed discarding a deleted file in Changes erasing an unrelated untracked file at the same path ([#15126](https://github.com/getpaseo/paseo/pull/15126) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed **Commit All** committing unresolved merge conflict markers ([#15309](https://github.com/getpaseo/paseo/pull/15309) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed **Pull** aborting an in-progress merge or rebase and discarding staged conflict resolutions ([#15124](https://github.com/getpaseo/paseo/pull/15124) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed **Push** pushing a detached rebase `HEAD` to the original branch during a conflict ([#15128](https://github.com/getpaseo/paseo/pull/15128) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed **Switch Branch** checking out a same-named tag after branch deletion or recreating an existing tracking branch ([#15133](https://github.com/getpaseo/paseo/pull/15133) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed archiving a workspace deleting uncommitted nested-worktree changes or submodule-only commits without warning ([#14655](https://github.com/getpaseo/paseo/pull/14655), [#14975](https://github.com/getpaseo/paseo/pull/14975) by [@qiushi-dev](https://github.com/qiushi-dev))
- Fixed Files crashing when an older daemon lists a filename containing `\r` as its parent folder ([#15139](https://github.com/getpaseo/paseo/pull/15139) by [@Zanger67](https://github.com/Zanger67))
- Fixed reloading a chat mid-turn duplicating an earlier reply or truncating a long reply when the turn ends ([#15002](https://github.com/getpaseo/paseo/pull/15002), [#15218](https://github.com/getpaseo/paseo/pull/15218))
- Fixed a chat staying behind after reconnecting when the daemon missed a message ([#14969](https://github.com/getpaseo/paseo/pull/14969))
- Fixed a React crash when 17 or more root agents are created or archived quickly in one workspace ([#14271](https://github.com/getpaseo/paseo/pull/14271))
- Fixed retained web and desktop chats landing ~41 px above the bottom when switching back ([#14049](https://github.com/getpaseo/paseo/pull/14049))
- Fixed attachment chips oscillating continuously on web and desktop when type labels wrap ([#14554](https://github.com/getpaseo/paseo/pull/14554) by [@ZionJura](https://github.com/ZionJura))
- Fixed long Mermaid flowchart labels clipping at fractional display scales like 175% ([#14193](https://github.com/getpaseo/paseo/pull/14193) by [@hadarhe](https://github.com/hadarhe), [@jasonhnd](https://github.com/jasonhnd))
- Fixed Mermaid diagrams getting stuck on raw source when their iframe reloads mid-render ([#14827](https://github.com/getpaseo/paseo/pull/14827) by [@puchkoff](https://github.com/puchkoff))
- Fixed pressing Enter on radio and checkbox options in question cards doing nothing on web and desktop ([#15254](https://github.com/getpaseo/paseo/pull/15254) by [@monarchmaisuriya](https://github.com/monarchmaisuriya))
- Fixed spoken voice-mode replies preventing text selection and copying on web and desktop ([#14616](https://github.com/getpaseo/paseo/pull/14616) by [@bg172](https://github.com/bg172))
- Fixed attaching files with `%` in their names failing or reading a neighboring file ([#14500](https://github.com/getpaseo/paseo/pull/14500))
- Fixed **Rename workspace** losing focus to the screen behind the modal ([#14532](https://github.com/getpaseo/paseo/pull/14532))
- Fixed switching workspaces with different right-sidebar layouts flashing the old chat in the new layout ([#15159](https://github.com/getpaseo/paseo/pull/15159))
- Fixed workspaces with many saved Explorer tabs freezing on reload even when Explorer is closed ([#14586](https://github.com/getpaseo/paseo/pull/14586))
- Fixed **Schedules** hiding **Project directory** and **New worktree** until Git status finishes loading ([#14779](https://github.com/getpaseo/paseo/pull/14779))
- Fixed prompt authors and avatars vanishing from shared chats after reconnecting or reloading ([#14730](https://github.com/getpaseo/paseo/pull/14730))
- Fixed the iOS composer breaking Japanese and Korean IME composition and jumping the caret during mid-text edits ([#6429](https://github.com/getpaseo/paseo/pull/6429) by [@yayugu](https://github.com/yayugu))
- Fixed iOS crashing when long-pressing a Markdown link containing an image ([#14688](https://github.com/getpaseo/paseo/pull/14688) by [@luoph](https://github.com/luoph))
- Fixed the iOS composer floating over the chat after sending a multiline message and dismissing the keyboard ([#14673](https://github.com/getpaseo/paseo/pull/14673))
- Fixed iOS and GPUI code blocks ignoring the chosen **Syntax theme** ([#14032](https://github.com/getpaseo/paseo/pull/14032))
- Fixed tapping links inside Markdown tables doing nothing on Android ([#14725](https://github.com/getpaseo/paseo/pull/14725) by [@Sibirius](https://github.com/Sibirius))
- Fixed dragging the Changes file-tree divider crashing on tablets and foldables ([#14836](https://github.com/getpaseo/paseo/pull/14836))
- Fixed reopening the phone Changes sidebar resetting diff scroll or misaligning headers, and fixed subpixel shimmer between files on Android ([#15287](https://github.com/getpaseo/paseo/pull/15287), [#15319](https://github.com/getpaseo/paseo/pull/15319))
- Fixed compact sidebar press highlights flashing the previous theme's color after an automatic theme switch on iOS ([#15263](https://github.com/getpaseo/paseo/pull/15263))
- Fixed folded iPhone Duo layouts cutting off Changes in compact Explorer and letting background workspace buttons catch taps through Agent Settings ([#14986](https://github.com/getpaseo/paseo/pull/14986), [#15016](https://github.com/getpaseo/paseo/pull/15016) by [@As-ra-i](https://github.com/As-ra-i))
- Fixed touch tab close buttons clipping short labels on tablets and foldables, and stopped native dropdowns from stretching across rows ([#14631](https://github.com/getpaseo/paseo/pull/14631), [#15224](https://github.com/getpaseo/paseo/pull/15224), [#15323](https://github.com/getpaseo/paseo/pull/15323))
- Fixed clicking **Display** in the compact workspace drawer dragging the Windows Electron window ([#14335](https://github.com/getpaseo/paseo/pull/14335) by [@GeorgeR](https://github.com/GeorgeR))
- Fixed the Windows taskbar icon appearing undersized inside its slot ([#14418](https://github.com/getpaseo/paseo/pull/14418) by [@yayugu](https://github.com/yayugu))
- Fixed Electron printing timestamped startup logs to `stdout` during CLI passthrough ([#15242](https://github.com/getpaseo/paseo/pull/15242) by [@vicpon](https://github.com/vicpon))
- Fixed `paseo .` and `paseo agent open` missing the Windows desktop app installed in `Program Files` ([#15247](https://github.com/getpaseo/paseo/pull/15247) by [@may1102-1909](https://github.com/may1102-1909))
- Fixed Parakeet v2 and v3 local dictation downloads failing with size mismatches after upstream archive updates ([#14511](https://github.com/getpaseo/paseo/pull/14511), [#15059](https://github.com/getpaseo/paseo/pull/15059) by [@BajajGirik](https://github.com/BajajGirik))
- Fixed buffered local dictation replays timing out and switching chats mid-transcription dropping the transcript ([#15036](https://github.com/getpaseo/paseo/pull/15036), [#15171](https://github.com/getpaseo/paseo/pull/15171))
- Fixed Claude Code messages sent while a session loads getting dropped or answered in the wrong turn ([#14686](https://github.com/getpaseo/paseo/pull/14686))
- Fixed Claude Code compaction spinners staying stuck when compaction spans two timeline pages ([#14979](https://github.com/getpaseo/paseo/pull/14979))
- Fixed Codex agents staying stuck as running after a failed reconnect ([#14545](https://github.com/getpaseo/paseo/pull/14545) by [@thomasvan](https://github.com/thomasvan))
- Fixed **Reload** missing a final Codex reply when closing an agent raced with turn completion ([#15267](https://github.com/getpaseo/paseo/pull/15267) by [@yurenpai](https://github.com/yurenpai))
- Fixed native Codex subagents staying stuck as running forever after a daemon crash ([#14758](https://github.com/getpaseo/paseo/pull/14758) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed steering OpenCode while a question card is open dismissing the question and dropping the steer ([#13683](https://github.com/getpaseo/paseo/pull/13683) by [@Tong-bit-art](https://github.com/Tong-bit-art), [@puchkoff](https://github.com/puchkoff))
- Fixed OpenCode web searches appearing as unknown tools in the timeline ([#12240](https://github.com/getpaseo/paseo/pull/12240) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed steering an active Antigravity turn canceling running tools ([#14432](https://github.com/getpaseo/paseo/pull/14432) by [@biodigitalfish](https://github.com/biodigitalfish), [@Kh05ifr4nD](https://github.com/Kh05ifr4nD))
- Fixed Antigravity framed errors showing as completed turns instead of failed turns ([#14535](https://github.com/getpaseo/paseo/pull/14535) by [@shofel](https://github.com/shofel))
- Fixed Antigravity usage disappearing when a quota bucket exceeds 100% ([#14786](https://github.com/getpaseo/paseo/pull/14786) by [@kim0](https://github.com/kim0))
- Fixed Copilot usage hiding the premium quota once it hits 100% ([#15176](https://github.com/getpaseo/paseo/pull/15176) by [@DANamic](https://github.com/DANamic))
- Fixed Mistral Vibe failing sign-in checks on hosts where startup takes over 10 seconds ([#14590](https://github.com/getpaseo/paseo/pull/14590))
- Fixed Pi `codemode` script tool calls splitting into separate chat cards and bloating history ([#14962](https://github.com/getpaseo/paseo/pull/14962))
- Fixed canceling a running agent marking the chat unread and sending a finished push notification ([#12394](https://github.com/getpaseo/paseo/pull/12394) by [@x9x9x9x9x9x91](https://github.com/x9x9x9x9x9x91))
- Fixed scoped sessions failing to attach files or load uploaded image previews ([#15296](https://github.com/getpaseo/paseo/pull/15296))
- Fixed a revoked device session becoming resumable again if ended while setting the first host password ([#14789](https://github.com/getpaseo/paseo/pull/14789))
- Fixed rolling back to an older daemon after SQLite workspace migration failing to start ([#14669](https://github.com/getpaseo/paseo/pull/14669))
- Fixed the daemon exiting on Windows while cleaning up an old terminal worker, and stopped background Git reads from outliving shutdown ([#14507](https://github.com/getpaseo/paseo/pull/14507), [#14515](https://github.com/getpaseo/paseo/pull/14515))
- Fixed Linux daemon process-launcher hangs after event-loop stalls or lost stdio sockets ([#15067](https://github.com/getpaseo/paseo/pull/15067))
- Fixed transient `EMFILE`, `EAGAIN`, or `ENOMEM` spawn errors marking installed provider CLIs unavailable ([#15025](https://github.com/getpaseo/paseo/pull/15025) by [@ldming](https://github.com/ldming))
- Fixed one stalled client disconnecting other clients sharing a connected-host route ([#14646](https://github.com/getpaseo/paseo/pull/14646))
- Fixed malformed session frames crashing client dispatch, unbounded file uploads, and unbounded memory growth during slow sync catch-up ([#13893](https://github.com/getpaseo/paseo/pull/13893), [#14058](https://github.com/getpaseo/paseo/pull/14058) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed resizing JPEG screenshots missing a trailing EOI marker failing with `ImageDecodeError` ([#14893](https://github.com/getpaseo/paseo/pull/14893) by [@Gauravchaudhary76](https://github.com/Gauravchaudhary76))
- Fixed file links into nested repos failing with `No file found` in workspaces with over 20,000 entries ([#14728](https://github.com/getpaseo/paseo/pull/14728) by [@monarchmaisuriya](https://github.com/monarchmaisuriya))
- Fixed removing a project mid-import leaving the session stuck as already imported ([#14715](https://github.com/getpaseo/paseo/pull/14715) by [@yurenpai](https://github.com/yurenpai))
- Fixed parent agents staying stuck waiting when a remote subagent wakes without a turn or misses a completion ([#14324](https://github.com/getpaseo/paseo/pull/14324), [#14842](https://github.com/getpaseo/paseo/pull/14842))
- Fixed `create_agent` dropping `settings.systemPrompt` on connected hosts ([#14706](https://github.com/getpaseo/paseo/pull/14706) by [@feiiiiii5](https://github.com/feiiiiii5))
- Fixed `create_agent` MCP descriptions suggesting hardcoded models or local workspace creation to agent-scoped callers ([#12379](https://github.com/getpaseo/paseo/pull/12379) by [@igayowai](https://github.com/igayowai), [#14643](https://github.com/getpaseo/paseo/pull/14643) by [@Ben-Daming](https://github.com/Ben-Daming))
- Fixed agent tools rejecting day durations like `5d` and misreading `1d12h` as `12h` ([#15182](https://github.com/getpaseo/paseo/pull/15182) by [@DANamic](https://github.com/DANamic))
- Fixed `paseo stop --all`, `paseo stop --cwd`, and `paseo worktree ls` missing agents past the first 200 ([#14120](https://github.com/getpaseo/paseo/pull/14120) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed the experimental GPUI desktop client skipping client plugins, closing the window on `Cmd+W` / `Ctrl+W`, failing to render Markdown images, and not focusing the composer on workspace switch ([#13994](https://github.com/getpaseo/paseo/pull/13994), [#14345](https://github.com/getpaseo/paseo/pull/14345), [#14401](https://github.com/getpaseo/paseo/pull/14401), [#14424](https://github.com/getpaseo/paseo/pull/14424), [#14556](https://github.com/getpaseo/paseo/pull/14556), [#15237](https://github.com/getpaseo/paseo/pull/15237), [#15292](https://github.com/getpaseo/paseo/pull/15292) by [@matchy233](https://github.com/matchy233))

## 0.22.4 - 2026-12-22

### Added

- Added an opt-in **Hide notification previews** toggle under **Settings → Notifications** on push-capable iOS and non-F-Droid Android builds so notification payloads sent through Expo, APNs, and FCM omit message text, commands, paths, and plugin details ([#13799](https://github.com/getpaseo/paseo/pull/13799))

### Changed

- Changed the Docker base image from Debian 12 (`node:22-bookworm-slim`) to Debian 13 (`node:22-trixie-slim`), so child images installing packages with `apt-get` receive Debian 13 packages such as Git 2.47.3 ([#14272](https://github.com/getpaseo/paseo/pull/14272) by [@ShockaKhan](https://github.com/ShockaKhan))

### Fixed

- Fixed wide native dialogs on iPad and desktop sliding up from the bottom instead of fading in and out with their backdrop ([#13995](https://github.com/getpaseo/paseo/pull/13995))
- Fixed sidebar workspace rows, group headers, and section headers keeping fixed heights when increasing Interface size in Settings ([#12957](https://github.com/getpaseo/paseo/pull/12957) by [@jasonhnd](https://github.com/jasonhnd))
- Fixed dragging a tab over an HTML preview stalling the drag instead of splitting the pane ([#14187](https://github.com/getpaseo/paseo/pull/14187) by [@haehoonseo](https://github.com/haehoonseo))
- Fixed inline code spans separated by CJK punctuation failing to wrap and overflowing the chat pane on desktop and web ([#14489](https://github.com/getpaseo/paseo/pull/14489))
- Fixed pressing Enter in the desktop browser address bar dropping or overwriting the typed URL when a same-URL navigation fires ([#14204](https://github.com/getpaseo/paseo/pull/14204))
- Fixed **Copy path** and **Copy relative path** in Files trimming leading or trailing spaces from filenames ([#14399](https://github.com/getpaseo/paseo/pull/14399) by [@vh53](https://github.com/vh53))
- Fixed the voice thinking tone continuing to loop when a late transcript or turn arrives while stopping voice mode ([#13975](https://github.com/getpaseo/paseo/pull/13975))
- Fixed audible pauses between TTS sentences in voice mode by sending up to two unconfirmed audio segments ahead ([#14374](https://github.com/getpaseo/paseo/pull/14374) by [@bg172](https://github.com/bg172))
- Fixed gateway-prefixed Claude model IDs (such as `gateway/claude-opus-5-5[1m]`) missing `xhigh` when the underlying model supports it ([#12941](https://github.com/getpaseo/paseo/pull/12941) by [@puchkoff](https://github.com/puchkoff))
- Fixed OpenCode step usage reports picking up token totals and model limits from a newer session refresh ([#13726](https://github.com/getpaseo/paseo/pull/13726) by [@chanhopk](https://github.com/chanhopk))
- Fixed the composer continuing to show the previous mode after an OpenCode v2 command switches modes ([#14396](https://github.com/getpaseo/paseo/pull/14396) by [@axsuul](https://github.com/axsuul))
- Fixed Muse turns failing with `Invalid MSP frame` when returned text contains raw U+2028 or U+2029 Unicode line separators ([#8626](https://github.com/getpaseo/paseo/pull/8626) by [@kbitz](https://github.com/kbitz), [@pernakor](https://github.com/pernakor))
- Fixed background subagents staying stuck as running after a conversation rewind stops their turn ([#14312](https://github.com/getpaseo/paseo/pull/14312))
- Fixed rewinding a conversation hiding queued messages delivered together as one prompt along with their reply ([#14461](https://github.com/getpaseo/paseo/pull/14461) by [@NightMachinery](https://github.com/NightMachinery))
- Fixed queued follow-up messages between local agents displaying the sender's initial creation title instead of its renamed title ([#14363](https://github.com/getpaseo/paseo/pull/14363))
- Fixed Copilot Free usage reports omitting chat credits and inline completions while showing a disabled premium entry as fully used ([#14094](https://github.com/getpaseo/paseo/pull/14094))
- Fixed `servicePorts.portScript` bypassing plugins' `command.run.before` hook, which now runs with `purpose: "port"` so plugins can wrap or refuse port scripts ([#14382](https://github.com/getpaseo/paseo/pull/14382) by [@mygrexit](https://github.com/mygrexit))
- Fixed change requests whose head cannot be verified as a live base-repository branch (such as pull-ref heads on Gitea, Forgejo, or Codeberg) running workspace setup, scripts, and teardown automatically ([#14503](https://github.com/getpaseo/paseo/pull/14503))
- Fixed uncommitted, base, and commit diffs running repository `textconv` drivers, desktop development worktree Git checks omitting `core.fsmonitor=false` and `safe.bareRepository=explicit`, and wrapped Claude sessions running `--version` outside their launch wrap ([#14450](https://github.com/getpaseo/paseo/pull/14450))
- Fixed resolving merge request status failing with `GitLab CLI command failed` on legacy GitLab responses where `references` is `null` ([#6501](https://github.com/getpaseo/paseo/pull/6501))
- Fixed merging a checked-out branch into base silently merging a same-named tag instead ([#13989](https://github.com/getpaseo/paseo/pull/13989) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed pushing or creating a pull request failing with `src refspec ... matches more than one` when a local tag shares the branch name ([#13983](https://github.com/getpaseo/paseo/pull/13983) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed branch updates and commit history resolving short branch names to same-named tags ([#14098](https://github.com/getpaseo/paseo/pull/14098) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed Commit History returning truncated or mismatched file paths when `diff.relative=true` is configured in a nested workspace ([#13981](https://github.com/getpaseo/paseo/pull/13981) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed the branch switcher rejecting valid Git branch names such as `fix/#123-login` or non-ASCII names ([#14413](https://github.com/getpaseo/paseo/pull/14413) by [@puchkoff](https://github.com/puchkoff))
- Fixed `paseo.json` saved with a UTF-8 byte order mark being rejected as invalid JSON ([#14412](https://github.com/getpaseo/paseo/pull/14412) by [@puchkoff](https://github.com/puchkoff))
- Fixed `paseo.json` live updates staying disabled permanently when observation started before the workspace directory existed ([#14047](https://github.com/getpaseo/paseo/pull/14047))
- Fixed spurious Git metadata cache invalidations and redundant Git subprocess spawns across the 2-second racy write boundary ([#14440](https://github.com/getpaseo/paseo/pull/14440))
- Fixed background provider refresh logging a warning every 30 minutes for uninstalled providers without a cached ready catalog ([#14059](https://github.com/getpaseo/paseo/pull/14059))
- Fixed native Windows hosts always reporting the Server icon under Auto instead of detecting Laptop, Desktop, or Mini from SMBIOS chassis type ([#14305](https://github.com/getpaseo/paseo/pull/14305) by [@matchy233](https://github.com/matchy233))
- Fixed cross-host MCP `create_agent` and `create_workspace` calls hanging indefinitely when the remote connection drops before replying ([#14332](https://github.com/getpaseo/paseo/pull/14332))
- Fixed MCP `create_schedule` and `update_schedule` resolving relative `cwd` values from the daemon directory instead of the calling agent's directory and skipping `~` expansion on update ([#14411](https://github.com/getpaseo/paseo/pull/14411) by [@puchkoff](https://github.com/puchkoff))
- Fixed client catch-up replay dropping epoch-mismatched held frames or running overlapping catch-ups, and fixed relay flush failures losing or reordering buffered frames ([#13895](https://github.com/getpaseo/paseo/pull/13895) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed relay secure channels silently evicting the oldest queued pre-open frame past 200 sends instead of rejecting the excess send ([#14065](https://github.com/getpaseo/paseo/pull/14065) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed POSIX agent `--cwd` filters treating backslashes as path separators and matching sibling directories such as `team\archive` ([#13985](https://github.com/getpaseo/paseo/pull/13985) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed `paseo stop` and `paseo delete` accepting conflicting combinations of ID, `--cwd`, and `--all` instead of failing with `INVALID_OPTIONS` ([#14102](https://github.com/getpaseo/paseo/pull/14102) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed local `paseo schedule create` and `update` storing relative `--cwd` paths without resolving them from the caller's working directory ([#13987](https://github.com/getpaseo/paseo/pull/13987) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed local `paseo terminal create` and `ls` rejecting relative `--cwd` paths instead of resolving them from the caller's working directory ([#14096](https://github.com/getpaseo/paseo/pull/14096) by [@KiritoXDone](https://github.com/KiritoXDone))

## 0.22.3 - 2026-12-22

### Added

- Added Claude Opus 5.6 (default, with fast mode) and Claude Sonnet 5.6 to the built-in Claude catalog on Claude Code 2.1.354 or later, marking Opus 5.5 and Sonnet 5.5 as previous releases ([#14389](https://github.com/getpaseo/paseo/pull/14389))

### Changed

- Updated `@anthropic-ai/claude-agent-sdk` from `0.3.326` to `0.3.354`

### Fixed

- Fixed custom Claude models with unrecognized minor versions (such as `claude-opus-5-6`) reverting to the matching major model label in the composer selector after a turn ([#14380](https://github.com/getpaseo/paseo/pull/14380))
- Fixed Mistral Vibe 3.2.7 accounts signed in with OIDC missing from Usage on macOS, Linux, and Windows when using `VIBE_TOKEN_STORE=file` ([#14349](https://github.com/getpaseo/paseo/pull/14349))

## 0.22.2 - 2026-12-21

### Added

- Added a built-in Mistral Vibe provider powered by `vibe-acp` with approval modes, per-model thinking levels, and setup and sign-in diagnostics ([#14025](https://github.com/getpaseo/paseo/pull/14025), [#14062](https://github.com/getpaseo/paseo/pull/14062), [#14083](https://github.com/getpaseo/paseo/pull/14083), [#14085](https://github.com/getpaseo/paseo/pull/14085))
- Added Mistral Vibe plan usage and extra usage tracking to the Usage modal ([#9041](https://github.com/getpaseo/paseo/pull/9041) by [@wanno-drijfhout](https://github.com/wanno-drijfhout), [@web3isthefuture](https://github.com/web3isthefuture))
- Added `client.addSidebarFooterIcon` and `SidebarFooterIcon` so plugins can add compact icon buttons with badges to the sidebar footer ([#13543](https://github.com/getpaseo/paseo/pull/13543) by [@michaelmwu](https://github.com/michaelmwu))
- Added support for `workflow_v2` and future Hub trigger formats in `paseo hub export` and `paseo hub run` ([#13745](https://github.com/getpaseo/paseo/pull/13745))

### Improved

- Cached timeline row matching to speed up opening chats with long turns ([#13498](https://github.com/getpaseo/paseo/pull/13498) by [@tomgrin10](https://github.com/tomgrin10))
- Skipped idle parent agents and batched active parent reads when scanning running provider subagents ([#13883](https://github.com/getpaseo/paseo/pull/13883) by [@maci0](https://github.com/maci0))
- Batched pull request discovery and check polling for authenticated GitHub Enterprise repositories on the same host ([#13914](https://github.com/getpaseo/paseo/pull/13914) by [@jgiannuzzi](https://github.com/jgiannuzzi))
- Translated remaining Settings sections, host navigation, Git hints, and workspace labels into Simplified Chinese ([#6291](https://github.com/getpaseo/paseo/pull/6291) by [@dillonzq](https://github.com/dillonzq), [@stevenwang288](https://github.com/stevenwang288))
- Added missing Russian and Arabic plural forms for workspace label removal confirmations and onboarding project selection buttons ([#13863](https://github.com/getpaseo/paseo/pull/13863) by [@is-pan](https://github.com/is-pan))

### Fixed

- Fixed opening an idle or post-restart chat hiding the mode picker and **Rewind** menu until a message was sent ([#14294](https://github.com/getpaseo/paseo/pull/14294))
- Fixed long Settings dropdown menus such as Voice Kit languages overflowing the viewport without scrolling ([#14250](https://github.com/getpaseo/paseo/pull/14250) by [@robinhur](https://github.com/robinhur))
- Fixed pasting clipboard content that contains both text and an image dropping the text instead of pasting the text and attaching the image ([#6122](https://github.com/getpaseo/paseo/pull/6122) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed rewinding a sent message dropping its attached images and uploaded files instead of restoring them into the composer ([#11467](https://github.com/getpaseo/paseo/pull/11467) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed switching back to a terminal workspace with `Cmd+1`–`9` or `Ctrl+1`–`9` leaving the terminal unfocused until clicked ([#7151](https://github.com/getpaseo/paseo/pull/7151) by [@cih1120](https://github.com/cih1120))
- Fixed pressing `Ctrl+W` while Command Center is open closing the desktop window on Linux and Windows ([#11279](https://github.com/getpaseo/paseo/pull/11279) by [@danberindei](https://github.com/danberindei))
- Fixed clicking a desktop tab's close button repeatedly without moving the pointer selecting the next tab instead of closing it ([#13919](https://github.com/getpaseo/paseo/pull/13919) by [@chanhopk](https://github.com/chanhopk))
- Fixed long ACP permission and question option labels clipping to one line instead of wrapping inside the card ([#13875](https://github.com/getpaseo/paseo/pull/13875) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed web and desktop Mermaid Gantt charts rendering 240 px wide with overlapping date labels instead of filling the message column ([#13190](https://github.com/getpaseo/paseo/pull/13190) by [@jasonhnd](https://github.com/jasonhnd))
- Fixed opening dense single-line source files such as minified JSON freezing the Android app ([#6447](https://github.com/getpaseo/paseo/pull/6447) by [@ThePharmer](https://github.com/ThePharmer))
- Fixed swiping right inside a mobile file preview or subagent sheet opening the workspace drawer behind it ([#11342](https://github.com/getpaseo/paseo/pull/11342))
- Fixed saved sidebar label filters dropping labels from slower or offline hosts when another host's catalog loads first ([#13948](https://github.com/getpaseo/paseo/pull/13948) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed a workspace row hiding a pending permission request behind a newer running chat when workspace updates arrive late ([#13282](https://github.com/getpaseo/paseo/pull/13282) by [@jasonhnd](https://github.com/jasonhnd), [@jacob-dietle](https://github.com/jacob-dietle))
- Fixed desktop update download progress bars omitting their percentage value for screen readers ([#13865](https://github.com/getpaseo/paseo/pull/13865) by [@is-pan](https://github.com/is-pan))
- Fixed desktop `browser_resize` returning before the guest viewport updated so immediate reads could see the previous dimensions ([#13957](https://github.com/getpaseo/paseo/pull/13957))
- Fixed dictation dropping later spoken audio or duplicating earlier segments when stopping while an earlier segment is still being transcribed ([#7518](https://github.com/getpaseo/paseo/pull/7518) by [@yuruiz](https://github.com/yuruiz))
- Fixed empty dictation results silently discarding the recording instead of explaining the empty transcript and offering **Retry** ([#8355](https://github.com/getpaseo/paseo/pull/8355) by [@NightMachinery](https://github.com/NightMachinery))
- Fixed dictation sending an unrequested built-in English transcription instruction that biased non-English speech recognition ([#8895](https://github.com/getpaseo/paseo/pull/8895) by [@d0zingcat](https://github.com/d0zingcat), [@joeyhotz](https://github.com/joeyhotz))
- Fixed the first Claude Code tool call after automatic compaction staying stuck as running instead of settling with its result ([#11296](https://github.com/getpaseo/paseo/pull/11296) by [@monarchmaisuriya](https://github.com/monarchmaisuriya))
- Fixed follow-up messages blocking on **Send now** when steering a running Codex goal that reuses an active turn ([#14124](https://github.com/getpaseo/paseo/pull/14124) by [@djbclark](https://github.com/djbclark))
- Fixed Codex `UserPromptSubmit` hook rejections ending silently instead of showing the hook's rejection reason in the timeline ([#8640](https://github.com/getpaseo/paseo/pull/8640) by [@scottzh-fw](https://github.com/scottzh-fw))
- Fixed fully rejected Codex prompt hooks reporting an empty successful turn to automation callers instead of failing with the rejection reason ([#8647](https://github.com/getpaseo/paseo/pull/8647))
- Fixed expanded OMP and Pi search cards showing no details or raw JSON instead of the returned search matches ([#13965](https://github.com/getpaseo/paseo/pull/13965) by [@pietrobondioli](https://github.com/pietrobondioli))
- Fixed foreground Pi scripted workflow workers missing from the **Subagents** track and transcript viewer ([#7241](https://github.com/getpaseo/paseo/pull/7241) by [@kushaldotdev](https://github.com/kushaldotdev))
- Fixed Pi codemode receiving plain text instead of structured objects and error rejections from native Paseo tools ([#14141](https://github.com/getpaseo/paseo/pull/14141))
- Fixed importing a named Pi session discarding its explicit `/name` in favor of the first prompt ([#13904](https://github.com/getpaseo/paseo/pull/13904) by [@x12315](https://github.com/x12315))
- Fixed graceful daemon shutdown discarding restart recovery intent for active Pi turns ([#8703](https://github.com/getpaseo/paseo/pull/8703))
- Fixed Oh My Pi (OMP) repeating unchanged mounted MCP tool notices in the timeline after idle runtime restarts ([#8669](https://github.com/getpaseo/paseo/pull/8669) by [@luoph](https://github.com/luoph))
- Fixed switching models in an ACP session keeping the previous model's thinking level and option ID ([#14215](https://github.com/getpaseo/paseo/pull/14215) by [@gengjiawen](https://github.com/gengjiawen))
- Fixed ACP agent plan checklists showing in-progress steps as waiting instead of preserving their active status in timeline todos ([#14276](https://github.com/getpaseo/paseo/pull/14276) by [@alfred0zhu](https://github.com/alfred0zhu))
- Fixed Antigravity usage cards listing weekly windows before `5h` windows within each model group ([#12868](https://github.com/getpaseo/paseo/pull/12868) by [@BoYanZh](https://github.com/BoYanZh))
- Fixed Antigravity usage hiding JSON error messages behind the generic sign-in error when `agy` exits non-zero ([#13525](https://github.com/getpaseo/paseo/pull/13525) by [@linxMeng23](https://github.com/linxMeng23), [@scimaster](https://github.com/scimaster))
- Fixed the Goose model picker continuing to show stale models after Goose backend configuration changes until Paseo restarts ([#13949](https://github.com/getpaseo/paseo/pull/13949) by [@i386](https://github.com/i386))
- Fixed mobile plugin views throwing `Object is not a function` when a plugin declares a variable name that collides with compiled host imports ([#14183](https://github.com/getpaseo/paseo/pull/14183) by [@GeorgeR](https://github.com/GeorgeR))
- Fixed **Import Session** returning zero sessions for plugin providers such as Antigravity and Muse on the first request after daemon startup ([#11255](https://github.com/getpaseo/paseo/pull/11255) by [@QSothoth](https://github.com/QSothoth))
- Fixed enabling an already-running plugin failing and rolling back required plugins to disabled in `config.json` ([#13934](https://github.com/getpaseo/paseo/pull/13934) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed File Explorer trimming leading or trailing spaces from filenames and reading, renaming, or deleting the wrong sibling file ([#14104](https://github.com/getpaseo/paseo/pull/14104) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed Commit History listing no files for a repository's initial commit when Git has `log.showRoot=false` ([#14100](https://github.com/getpaseo/paseo/pull/14100) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed Git diffs dropping blank context lines, shifting line numbers, and breaking syntax highlighting when `diff.suppressBlankEmpty=true` is configured ([#13928](https://github.com/getpaseo/paseo/pull/13928) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed manual checkout refreshes returning stale diff stats when edits were made while an earlier refresh was already running ([#14129](https://github.com/getpaseo/paseo/pull/14129))
- Fixed an unreadable or corrupt `projects.json` loading as empty and being overwritten on the next project write ([#14045](https://github.com/getpaseo/paseo/pull/14045) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed one failed agent metadata write silently dropping subsequent queued snapshots and aborting agent removal ([#14050](https://github.com/getpaseo/paseo/pull/14050) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed filtered agent subscriptions tombstoning still-active agents in directory sync and leaving ghost agents after reconnect ([#13938](https://github.com/getpaseo/paseo/pull/13938) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed durable cross-host agent subscriptions failing to reconnect and deliver missed completions after the remote host link drops ([#14168](https://github.com/getpaseo/paseo/pull/14168) by [@SuZipei](https://github.com/SuZipei))
- Fixed restarting the daemon during an extended final schedule run leaving the active schedule with no next run time ([#14108](https://github.com/getpaseo/paseo/pull/14108) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed pressing **Stop** on a saved agent before its runtime loads failing with `Agent not found` ([#9389](https://github.com/getpaseo/paseo/pull/9389) by [@keevaspeyer10x](https://github.com/keevaspeyer10x))
- Fixed transient runtime safety check failures resetting an idle agent's one-hour cleanup timer under memory pressure ([#8469](https://github.com/getpaseo/paseo/pull/8469))
- Fixed Windows executable lookup preferring the worker's working directory over an earlier `PATH` entry ([#14138](https://github.com/getpaseo/paseo/pull/14138) by [@is-pan](https://github.com/is-pan))
- Fixed the daemon serving Brotli or gzip web assets even when a client's `Accept-Encoding` header excludes them ([#13813](https://github.com/getpaseo/paseo/pull/13813) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed the `list_profiles` MCP tool description telling agents to pass `model`, `modeId`, and `thinkingOptionId` at the top level of `create_agent` instead of under `provider` and `settings` ([#14218](https://github.com/getpaseo/paseo/pull/14218) by [@puchkoff](https://github.com/puchkoff))
- Fixed `paseo --host ssh://... daemon status` timing out during slow SSH handshakes or slow provider discovery ([#6264](https://github.com/getpaseo/paseo/pull/6264))
- Fixed `paseo archive`, `paseo agent detach`, and `paseo agent reload` silently acting on the wrong agent when given an ambiguous ID prefix ([#13931](https://github.com/getpaseo/paseo/pull/13931) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed CLI integer options for schedules, heartbeats, agent logs, and terminal capture silently truncating fractional or suffixed values instead of rejecting them ([#6674](https://github.com/getpaseo/paseo/pull/6674) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed `paseo logs` plain-text output omitting timeline error notifications ([#13932](https://github.com/getpaseo/paseo/pull/13932) by [@codekongdev](https://github.com/codekongdev))
- Fixed `paseo ls -a` showing archived agents without an `ARCHIVED` column ([#8620](https://github.com/getpaseo/paseo/pull/8620) by [@hamzabhulla](https://github.com/hamzabhulla))

## 0.22.1 - 2026-12-19

### Fixed

- Fixed the Antigravity provider connection closing, which interrupted every Antigravity agent, when resuming a session with nested subagents ([#14026](https://github.com/getpaseo/paseo/pull/14026))
- Fixed the Antigravity provider connection closing when a subagent is closed while its own subagent is still being discovered ([#14063](https://github.com/getpaseo/paseo/pull/14063))
- Fixed Markdown text in iOS and Android chat messages briefly rendering blank when messages first appear ([#13974](https://github.com/getpaseo/paseo/pull/13974))
- Fixed iOS and Android chats flashing a blank viewport when switching to a cached chat that is behind ([#14005](https://github.com/getpaseo/paseo/pull/14005))
- Fixed chats jumping to an older turn before showing the latest messages when switching to a cached chat that is more than one page behind ([#14005](https://github.com/getpaseo/paseo/pull/14005))
- Fixed `Cannot find module 'zod-aot'` type errors when type-checking plugins that use `@getpaseo/plugin` or `@getpaseo/protocol` 0.22.0 ([#14061](https://github.com/getpaseo/paseo/pull/14061))

## 0.22.0 - 2026-12-18

- **Workspaces without a project:** Start a task without picking a repository, and find, pin, archive, or restore standalone workspaces under **No project** in the sidebar. ([#12887](https://github.com/getpaseo/paseo/pull/12887), [#13327](https://github.com/getpaseo/paseo/pull/13327), [#13340](https://github.com/getpaseo/paseo/pull/13340))
- **External MCP server:** Connect external MCP clients and cloud apps to Paseo's tools using per-app tokens or OAuth sign-in approved from your connected devices. ([#11988](https://github.com/getpaseo/paseo/pull/11988), [#12603](https://github.com/getpaseo/paseo/pull/12603), [#13537](https://github.com/getpaseo/paseo/pull/13537))
- **Safer archive checks:** Paseo checks for uncommitted changes, running agents, and plugin warnings before archiving a workspace or removing a project, and cleans up Paseo-managed folders cleanly. ([#13413](https://github.com/getpaseo/paseo/pull/13413) by [@joshuabke](https://github.com/joshuabke), [@plfavreau](https://github.com/plfavreau))
- **Faster startup and Git:** Daemon startup and workspace refreshes spawn far fewer Git subprocesses by caching metadata and limiting live watchers to active workspaces, while desktop launch is faster with V8 code caching and a smaller initial bundle. ([#10621](https://github.com/getpaseo/paseo/pull/10621), [#12533](https://github.com/getpaseo/paseo/pull/12533), [#13385](https://github.com/getpaseo/paseo/pull/13385), [#13539](https://github.com/getpaseo/paseo/pull/13539), [#13540](https://github.com/getpaseo/paseo/pull/13540), [#13544](https://github.com/getpaseo/paseo/pull/13544), [#13545](https://github.com/getpaseo/paseo/pull/13545), [#13676](https://github.com/getpaseo/paseo/pull/13676), [#13677](https://github.com/getpaseo/paseo/pull/13677), [#13678](https://github.com/getpaseo/paseo/pull/13678), [#13704](https://github.com/getpaseo/paseo/pull/13704), [#13723](https://github.com/getpaseo/paseo/pull/13723), [#13729](https://github.com/getpaseo/paseo/pull/13729), [#13746](https://github.com/getpaseo/paseo/pull/13746), [#13763](https://github.com/getpaseo/paseo/pull/13763), [#13782](https://github.com/getpaseo/paseo/pull/13782), [#13784](https://github.com/getpaseo/paseo/pull/13784), [#13786](https://github.com/getpaseo/paseo/pull/13786), [#13807](https://github.com/getpaseo/paseo/pull/13807) by [@luoph](https://github.com/luoph), [@maci0](https://github.com/maci0), [@RRD-dev](https://github.com/RRD-dev), [@viiqswim](https://github.com/viiqswim))
- **Smoother sidebar and switching:** Sidebar grouping and mobile drawer transitions stay responsive through rapid swipes, keep the active highlight live across drawer reopens, and avoid empty-state flashes on launch. ([#13437](https://github.com/getpaseo/paseo/pull/13437), [#13456](https://github.com/getpaseo/paseo/pull/13456), [#13459](https://github.com/getpaseo/paseo/pull/13459), [#13467](https://github.com/getpaseo/paseo/pull/13467), [#13470](https://github.com/getpaseo/paseo/pull/13470), [#13542](https://github.com/getpaseo/paseo/pull/13542), [#13595](https://github.com/getpaseo/paseo/pull/13595) by [@LiebeLee](https://github.com/LiebeLee))
- **Tab and subagent archival:** Rapid tab close and reopen toggles settle without restarting agents, cross-workspace subagent tabs stay closed after reload, and finished provider subagents archive durably across devices. ([#13535](https://github.com/getpaseo/paseo/pull/13535))
- **Single-row attachment strip:** Composer and sent-message attachments now stay on one compact row at every width instead of stacking into tall pill lists. ([#12986](https://github.com/getpaseo/paseo/pull/12986), [#13464](https://github.com/getpaseo/paseo/pull/13464))
- **Private local daemon IPC:** Local CLI and Desktop now connect over a private Unix socket or Windows named pipe instead of a replayable token file. Localhost TCP connections to a password-protected daemon now require the daemon password; see [password authentication](https://paseo.sh/docs/configuration#password-authentication). ([#13415](https://github.com/getpaseo/paseo/pull/13415), [#13671](https://github.com/getpaseo/paseo/pull/13671), [#13674](https://github.com/getpaseo/paseo/pull/13674), [#13862](https://github.com/getpaseo/paseo/pull/13862))
- **Nightly release channel:** Opt into daily Nightly builds across Desktop, npm, Android APK, iOS TestFlight, and experimental native GPUI desktop builds. ([#13290](https://github.com/getpaseo/paseo/pull/13290), [#13339](https://github.com/getpaseo/paseo/pull/13339), [#13419](https://github.com/getpaseo/paseo/pull/13419), [#13792](https://github.com/getpaseo/paseo/pull/13792), [#13844](https://github.com/getpaseo/paseo/pull/13844))
- **Antigravity subagents and todos:** Antigravity subagents now appear as navigable subsessions with live timelines, and Antigravity task updates render as Paseo todo items. ([#11981](https://github.com/getpaseo/paseo/pull/11981), [#11990](https://github.com/getpaseo/paseo/pull/11990) by [@mcowger](https://github.com/mcowger))

### Breaking

- Replaced `notifyOnFinish` on `create_agent` and `send_agent_prompt` with durable agent subscriptions (`subscribe_agent`, `unsubscribe_agent`, `list_agent_subscriptions`) and explicit `detached` and `subscribe` options on `create_agent` ([#13335](https://github.com/getpaseo/paseo/pull/13335))

### Added

- Added session and persistent approval choices to Codex Computer Use permission cards ([#11919](https://github.com/getpaseo/paseo/pull/11919) by [@kevinle128](https://github.com/kevinle128))
- Added vertical swipe scrolling for mouse-aware fullscreen apps in the Android and iOS terminal ([#7775](https://github.com/getpaseo/paseo/pull/7775) by [@donghyeonan](https://github.com/donghyeonan))
- Added opening folder paths from Desktop terminals in Files or the local file manager ([#11811](https://github.com/getpaseo/paseo/pull/11811))
- Added line-delimited JSON streaming to `paseo attach --json` ([#12359](https://github.com/getpaseo/paseo/pull/12359) by [@djbclark](https://github.com/djbclark))
- Added waking agents when an existing comment on a watched GitHub pull request is edited ([#11156](https://github.com/getpaseo/paseo/pull/11156) by [@easyname889](https://github.com/easyname889))
- Added attaching workspace files to hidden file inputs through `browser_upload` ([#13652](https://github.com/getpaseo/paseo/pull/13652))
- Added opening workspace files from Codex `sandbox:/` links in chat ([#12913](https://github.com/getpaseo/paseo/pull/12913))
- Registered Paseo tools natively for Pi agents with deferred tool discovery ([#13296](https://github.com/getpaseo/paseo/pull/13296), [#13668](https://github.com/getpaseo/paseo/pull/13668))
- Added inline browser screenshot previews in OpenCode 1.x chat timelines ([#13628](https://github.com/getpaseo/paseo/pull/13628))

### Improved

- Ordered Command Center recent workspaces by the order you visited them on this device ([#13411](https://github.com/getpaseo/paseo/pull/13411))
- Released daemon memory held for archived workspaces, closed agents, and oversized diff caches ([#13675](https://github.com/getpaseo/paseo/pull/13675))
- Stopped accumulating transcripts in the desktop renderer for unopened provider subagents ([#12448](https://github.com/getpaseo/paseo/pull/12448))
- Opened idle chats without restarting their provider process to load slash commands ([#12831](https://github.com/getpaseo/paseo/pull/12831))
- Matched saved workspace paths asynchronously so opening projects and creating workspaces do not stall the daemon ([#13783](https://github.com/getpaseo/paseo/pull/13783) by [@vecyang1](https://github.com/vecyang1))
- Prepared History search matching once per request to speed up agent history searches ([#12455](https://github.com/getpaseo/paseo/pull/12455) by [@maci0](https://github.com/maci0))
- Updated legacy workspace projections incrementally per agent update instead of rebuilding the full list ([#12735](https://github.com/getpaseo/paseo/pull/12735) by [@maci0](https://github.com/maci0))
- Reused the ordered sidebar project list when workspaces sort automatically ([#13835](https://github.com/getpaseo/paseo/pull/13835) by [@maci0](https://github.com/maci0))
- Skipped redundant saves when restoring unchanged workspace panel paths ([#13843](https://github.com/getpaseo/paseo/pull/13843) by [@maci0](https://github.com/maci0))
- Mounted desktop file actions and **Open with** subscriptions only on file tabs instead of agent tabs ([#13871](https://github.com/getpaseo/paseo/pull/13871) by [@maci0](https://github.com/maci0))
- Showed each ACP model's own thinking levels when the provider reports per-model option metadata ([#13013](https://github.com/getpaseo/paseo/pull/13013))
- Showed the account's plan display name, such as Ultra, on the Claude usage card ([#13653](https://github.com/getpaseo/paseo/pull/13653) by [@joshuabke](https://github.com/joshuabke))
- Displayed custom `.ico` project icons that contain embedded PNGs on mobile ([#13586](https://github.com/getpaseo/paseo/pull/13586) by [@benthecarman](https://github.com/benthecarman))
- Sized native Mermaid diagram cards to match their chart aspect ratio on Android ([#12474](https://github.com/getpaseo/paseo/pull/12474))
- Made the entire left sidebar resize strip draggable ([#12372](https://github.com/getpaseo/paseo/pull/12372) by [@junjzhang](https://github.com/junjzhang))
- Removed the doubled inner border and notched corners on expanded Thinking and tool cards ([#13858](https://github.com/getpaseo/paseo/pull/13858) by [@davidyang](https://github.com/davidyang))
- Replaced raw OS socket errors with a clear delivery-uncertainty message when a connection drops while sending a prompt ([#12032](https://github.com/getpaseo/paseo/pull/12032) by [@tieo](https://github.com/tieo))
- Localized schedule creation, presets, and cron previews in all supported app languages ([#13733](https://github.com/getpaseo/paseo/pull/13733) by [@Urusung](https://github.com/Urusung))
- Updated the Korean label for **Schedules** across navigation and settings ([#12229](https://github.com/getpaseo/paseo/pull/12229) by [@Urusung](https://github.com/Urusung))
- Translated missing French labels in desktop settings and the workspace sidebar ([#12377](https://github.com/getpaseo/paseo/pull/12377) by [@badidou90](https://github.com/badidou90), [@RobertWPB](https://github.com/RobertWPB))
- Translated missing Russian labels in desktop and host settings ([#12310](https://github.com/getpaseo/paseo/pull/12310))

### Changed

- Changed chat timelines to start a new visual turn on every user prompt instead of predicting provider steering ([#13555](https://github.com/getpaseo/paseo/pull/13555))
- Treated repositories created with `--separate-git-dir` as local checkouts instead of linked worktrees ([#13524](https://github.com/getpaseo/paseo/pull/13524))
- Adjusted MCP notification guidance for non-steering agents to reflect that finish reports wait for turn end ([#13036](https://github.com/getpaseo/paseo/pull/13036))

### Plugins

- Labeled declined plugin tabs as blocked and added **Allow on this device** inside blocked plugin workspace panels ([#13673](https://github.com/getpaseo/paseo/pull/13673), [#13825](https://github.com/getpaseo/paseo/pull/13825) by [@sandy-wangzining](https://github.com/sandy-wangzining))
- Widened plugin composer status pills up to 240 px in wide panes so short labels are not cut off ([#12320](https://github.com/getpaseo/paseo/pull/12320) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed plugin header button tooltips staying open over their popover on desktop ([#12280](https://github.com/getpaseo/paseo/pull/12280) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed **Collapse turns** merging replies when a timeline plugin replaces a user prompt or agent message ([#11321](https://github.com/getpaseo/paseo/pull/11321))
- Fixed `PluginAgentSnapshot.backgroundWork.count` counting idle heartbeats as running background work ([#13511](https://github.com/getpaseo/paseo/pull/13511) by [@davidyang](https://github.com/davidyang))
- Fixed plugin ACP providers receiving uploaded files and references as raw JSON instead of readable text ([#12253](https://github.com/getpaseo/paseo/pull/12253) by [@benthecarman](https://github.com/benthecarman))
- Fixed cached web plugin bundles failing integrity verification and re-downloading on every reload over plain HTTP ([#13582](https://github.com/getpaseo/paseo/pull/13582) by [@tomgrin10](https://github.com/tomgrin10))
- Fixed a deleted workspace directory marking command-based ACP plugin providers as errored globally ([#13788](https://github.com/getpaseo/paseo/pull/13788) by [@thomasvan](https://github.com/thomasvan))
- Fixed closed agents briefly flashing as working when a plugin reads their history ([#12387](https://github.com/getpaseo/paseo/pull/12387) by [@monarchmaisuriya](https://github.com/monarchmaisuriya))

### Fixed

- Fixed an app crash when an activity heartbeat fires while a host connection is closing or switching ([#13684](https://github.com/getpaseo/paseo/pull/13684) by [@djbclark](https://github.com/djbclark))
- Fixed completed turns with no assistant text omitting the turn footer and **Fork** actions ([#13789](https://github.com/getpaseo/paseo/pull/13789))
- Fixed completed compaction updates closing an older unmatched compaction row and leaving the latest one spinning ([#13806](https://github.com/getpaseo/paseo/pull/13806) by [@Tong-bit-art](https://github.com/Tong-bit-art))
- Fixed workspace tab state drifting across retained-panel eviction, duplicate tab closes, and subagent tab labels ([#13750](https://github.com/getpaseo/paseo/pull/13750) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed older-history loading staying stuck settling after an outline or find jump ([#13748](https://github.com/getpaseo/paseo/pull/13748) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed workspaces with an existing agent flashing **New tab** on cold startup before agents hydrate ([#13604](https://github.com/getpaseo/paseo/pull/13604))
- Fixed opening a conversation restoring stale context usage, cost, and session metrics in the composer ([#13666](https://github.com/getpaseo/paseo/pull/13666) by [@pumpkinzomb](https://github.com/pumpkinzomb))
- Fixed syntax-colored Edit diff cards hiding inline word-change highlights ([#12290](https://github.com/getpaseo/paseo/pull/12290) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed the Context window and Turn stats hover card being clipped behind the desktop browser pane ([#12295](https://github.com/getpaseo/paseo/pull/12295) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed the chat outline preview card staying on screen when switching panes or leaving the window ([#13697](https://github.com/getpaseo/paseo/pull/13697) by [@regancz](https://github.com/regancz))
- Fixed the copy button overlapping the end of long lines in Markdown code blocks ([#13631](https://github.com/getpaseo/paseo/pull/13631) by [@Abulkosim](https://github.com/Abulkosim))
- Fixed single tildes in Markdown prose such as `(~$500)` accidentally rendering as strikethrough ([#13654](https://github.com/getpaseo/paseo/pull/13654))
- Fixed standalone numeric inline LaTeX formulas such as `$0.931$` rendering as raw text ([#12908](https://github.com/getpaseo/paseo/pull/12908) by [@puchkoff](https://github.com/puchkoff))
- Fixed Markdown table cells containing encoded newline entities breaking table rows ([#12849](https://github.com/getpaseo/paseo/pull/12849) by [@jasonhnd](https://github.com/jasonhnd))
- Fixed paragraphs placed after a nested list item rendering above the nested list on web and desktop ([#13701](https://github.com/getpaseo/paseo/pull/13701) by [@monarchmaisuriya](https://github.com/monarchmaisuriya))
- Fixed Korean particles attached to file paths in assistant replies breaking file links ([#13101](https://github.com/getpaseo/paseo/pull/13101) by [@Urusung](https://github.com/Urusung))
- Fixed Undo and Redo breaking in the composer after inserting an `@` file mention ([#11788](https://github.com/getpaseo/paseo/pull/11788))
- Fixed keyboard focus rings clipping at the top and bottom in the composer toolbar ([#12421](https://github.com/getpaseo/paseo/pull/12421) by [@matchy233](https://github.com/matchy233))
- Fixed the focus ring on the question card's **Other** input clipping inside its scroll container ([#13615](https://github.com/getpaseo/paseo/pull/13615) by [@matchy233](https://github.com/matchy233))
- Fixed Command Center workspace rows clipping titles and subtitles at larger interface font sizes ([#13104](https://github.com/getpaseo/paseo/pull/13104) by [@jasonhnd](https://github.com/jasonhnd))
- Fixed interactive buttons in HTML file previews breaking when page scripts access `localStorage` or `sessionStorage` ([#12942](https://github.com/getpaseo/paseo/pull/12942) by [@puchkoff](https://github.com/puchkoff))
- Fixed the desktop browser element picker selecting the page container instead of buttons under overlays ([#12053](https://github.com/getpaseo/paseo/pull/12053) by [@dgk-dev](https://github.com/dgk-dev))
- Fixed desktop deep links focusing a browser popup instead of a Paseo window ([#13744](https://github.com/getpaseo/paseo/pull/13744) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed running `daemon start --home <directory>` with the Linux desktop executable opening a project window instead of CLI mode ([#12160](https://github.com/getpaseo/paseo/pull/12160))
- Fixed desktop update check errors passing raw HTTP response bodies and headers to the UI ([#13218](https://github.com/getpaseo/paseo/pull/13218) by [@chanhopk](https://github.com/chanhopk))
- Fixed Android sidebar drawer swipes accidentally selecting underlying chat text ([#13471](https://github.com/getpaseo/paseo/pull/13471))
- Fixed scrolling chat text showing through the floating compact workspace header on Android and narrow screens ([#12471](https://github.com/getpaseo/paseo/pull/12471) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed the Android compact workspace header clipping the project name and crowding the tab count at 200% system font size ([#12269](https://github.com/getpaseo/paseo/pull/12269))
- Fixed compact Android modal sheets such as **Add custom model** sitting behind the software keyboard ([#12164](https://github.com/getpaseo/paseo/pull/12164) by [@dwyanewang](https://github.com/dwyanewang))
- Fixed picking a file over 50 MB on Android crashing with `OutOfMemoryError` before the size limit check ([#12427](https://github.com/getpaseo/paseo/pull/12427) by [@matchy233](https://github.com/matchy233))
- Fixed images passed inline when creating an agent not appearing in the first user message ([#12943](https://github.com/getpaseo/paseo/pull/12943))
- Fixed renamed terminal tabs reverting to the shell title after prompts or daemon reconnects ([#11765](https://github.com/getpaseo/paseo/pull/11765) by [@chirag127](https://github.com/chirag127))
- Fixed Claude Code WebSearch entries omitting result titles and links in the timeline ([#12298](https://github.com/getpaseo/paseo/pull/12298) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed prompts submitted to idle Claude Code chats by Claude Code plugins not showing in live chat until reload ([#12364](https://github.com/getpaseo/paseo/pull/12364))
- Fixed Node- and Bun-launched Claude Code sessions inheriting outer `CLAUDECODE` session markers ([#12254](https://github.com/getpaseo/paseo/pull/12254) by [@maci0](https://github.com/maci0))
- Fixed Claude Code model discovery leaving an empty `package.json` in the user home directory when `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` is set ([#13596](https://github.com/getpaseo/paseo/pull/13596) by [@minamorl](https://github.com/minamorl))
- Fixed changing a Claude Code agent's permission mode leaving runtime and persisted mode metadata stale ([#13680](https://github.com/getpaseo/paseo/pull/13680) by [@Tong-bit-art](https://github.com/Tong-bit-art))
- Fixed failed Claude Code turns dropping structured SDK authentication and rate-limit error codes ([#13216](https://github.com/getpaseo/paseo/pull/13216) by [@chanhopk](https://github.com/chanhopk))
- Fixed missing Claude Code session errors omitting the active Claude config directory ([#13791](https://github.com/getpaseo/paseo/pull/13791))
- Fixed Codex replies inserting extra horizontal rules before messages that follow tool calls ([#12429](https://github.com/getpaseo/paseo/pull/12429) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed Paseo agents delegated from Codex shells appearing at the top level instead of under their parent agent ([#11516](https://github.com/getpaseo/paseo/pull/11516) by [@luoph](https://github.com/luoph))
- Fixed temporary Codex helper sessions advertising unsupported `/goal` commands ([#12326](https://github.com/getpaseo/paseo/pull/12326) by [@kueronya](https://github.com/kueronya))
- Fixed failed Codex turns dropping structured failure reasons ([#13214](https://github.com/getpaseo/paseo/pull/13214) by [@chanhopk](https://github.com/chanhopk))
- Fixed standalone Codex updates failing to find the installation when a custom `CODEX_HOME` is set ([#13208](https://github.com/getpaseo/paseo/pull/13208) by [@chanhopk](https://github.com/chanhopk))
- Fixed Codex update checks failing when GitHub rate-limits unauthenticated release API requests ([#13699](https://github.com/getpaseo/paseo/pull/13699) by [@puchkoff](https://github.com/puchkoff))
- Fixed disabled Codex profiles or symlinked Codex homes allowing duplicate thread imports and premature archival ([#13314](https://github.com/getpaseo/paseo/pull/13314) by [@chanhopk](https://github.com/chanhopk))
- Fixed importing a named Codex session discarding its native thread name ([#13621](https://github.com/getpaseo/paseo/pull/13621) by [@yurenpai](https://github.com/yurenpai))
- Fixed new GitHub Copilot agents switching away from the selected model on the first turn ([#13816](https://github.com/getpaseo/paseo/pull/13816))
- Fixed Paseo's system prompt wrapper on Pi 1.2+ dropping prompt sections from later Pi extensions ([#12892](https://github.com/getpaseo/paseo/pull/12892))
- Fixed Pi extensions asking a question during conversation rewind hanging indefinitely ([#12970](https://github.com/getpaseo/paseo/pull/12970))
- Fixed interrupted Pi foreground tool calls replaying as permanently running after a restart or crash ([#8701](https://github.com/getpaseo/paseo/pull/8701))
- Fixed `@gotgenes/pi-subagents` runs ending with `steered` status staying stuck as running ([#13523](https://github.com/getpaseo/paseo/pull/13523) by [@scimaster](https://github.com/scimaster))
- Fixed Oh My Pi sessions with the `persistent` thinking level failing to open ([#13703](https://github.com/getpaseo/paseo/pull/13703) by [@omercnet](https://github.com/omercnet))
- Fixed Oh My Pi web search results omitting source titles and URLs in the timeline ([#12245](https://github.com/getpaseo/paseo/pull/12245) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed Oh My Pi sessions whose recorded model was removed failing to resume or import ([#12686](https://github.com/getpaseo/paseo/pull/12686))
- Fixed importing a named Oh My Pi session replacing its explicit title with the first prompt ([#13640](https://github.com/getpaseo/paseo/pull/13640) by [@yurenpai](https://github.com/yurenpai))
- Fixed OpenCode parent agents becoming unusable after a subagent's worktree directory is deleted ([#12036](https://github.com/getpaseo/paseo/pull/12036))
- Fixed OpenCode V2 failed turns dropping HTTP status and provider error codes ([#13228](https://github.com/getpaseo/paseo/pull/13228) by [@chanhopk](https://github.com/chanhopk))
- Fixed Antigravity usage failing to load when the CLI omits a model bucket window name ([#12343](https://github.com/getpaseo/paseo/pull/12343))
- Fixed Muse tasks failing on subagent transcript read errors, leaving finished subagents running, or resetting resumed models to default ([#8676](https://github.com/getpaseo/paseo/pull/8676) by [@kbitz](https://github.com/kbitz))
- Fixed creating an ACP agent failing when the selected model does not support the carried thinking level ([#13834](https://github.com/getpaseo/paseo/pull/13834) by [@KiritoKing](https://github.com/KiritoKing))
- Fixed importing an ACP session discarding its native session title ([#13644](https://github.com/getpaseo/paseo/pull/13644) by [@yurenpai](https://github.com/yurenpai))
- Fixed provider-side model switches reverting to the original model after reloading the agent ([#5588](https://github.com/getpaseo/paseo/pull/5588) by [@edosulai](https://github.com/edosulai))
- Fixed archiving or restoring a chat that switched providers leaving earlier native sessions unarchived ([#13527](https://github.com/getpaseo/paseo/pull/13527))
- Fixed auto-created workspaces from **Import Session** staying unnamed instead of using the imported session title ([#13630](https://github.com/getpaseo/paseo/pull/13630) by [@yurenpai](https://github.com/yurenpai))
- Fixed title seeding failures rolling back a successfully imported workspace ([#13711](https://github.com/getpaseo/paseo/pull/13711) by [@yurenpai](https://github.com/yurenpai))
- Fixed **Import Session** showing raw Windows paths instead of project labels when path casing or slashes differ ([#13718](https://github.com/getpaseo/paseo/pull/13718) by [@yurenpai](https://github.com/yurenpai))
- Fixed **Show all** in **Import Session** sending Windows sessions to an older workspace sharing the same directory ([#13681](https://github.com/getpaseo/paseo/pull/13681) by [@yurenpai](https://github.com/yurenpai))
- Fixed automatic workspace naming skipping the draft model before the first agent gains focus ([#13752](https://github.com/getpaseo/paseo/pull/13752) by [@haoyuqi](https://github.com/haoyuqi))
- Fixed an invalid or oversized first icon candidate leaving a project without an automatic icon when a valid one follows ([#12440](https://github.com/getpaseo/paseo/pull/12440) by [@antfubot](https://github.com/antfubot), [@kogekiplay](https://github.com/kogekiplay))
- Fixed Changes and commit history returning empty Git patches when the daemon inherits `GIT_LITERAL_PATHSPECS=1` ([#13821](https://github.com/getpaseo/paseo/pull/13821) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed discarding selected newly added files failing when Git hides untracked files via `status.showUntrackedFiles=no` ([#13811](https://github.com/getpaseo/paseo/pull/13811) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed checking out an upstream pull request from a fork clone tracking the fork's branch of the same name ([#12223](https://github.com/getpaseo/paseo/pull/12223) by [@suniceman](https://github.com/suniceman))
- Fixed `paseo worktree ls` missing newly created worktrees for up to 15 seconds due to stale cache entries ([#12713](https://github.com/getpaseo/paseo/pull/12713) by [@jasonhnd](https://github.com/jasonhnd))
- Fixed cloning GitLab, Gitea, or Forgejo URLs rejecting legal repository names containing `+`, `~`, or non-ASCII characters ([#13010](https://github.com/getpaseo/paseo/pull/13010) by [@willuhmjs](https://github.com/willuhmjs))
- Fixed cloning a repository directly into a filesystem root such as `D:/` or `/` failing ([#13725](https://github.com/getpaseo/paseo/pull/13725) by [@luckxine](https://github.com/luckxine))
- Fixed unrecognized non-GitHub hosts being misdetected as GitHub Enterprise and showing persistent `gh` errors in Changes ([#13030](https://github.com/getpaseo/paseo/pull/13030) by [@Abulkosim](https://github.com/Abulkosim))
- Fixed GitHub Enterprise Server pull request watches failing when API rate limiting is disabled ([#11956](https://github.com/getpaseo/paseo/pull/11956))
- Fixed pull request watches failing to wake agents when remaining pending checks settle with failures ([#13691](https://github.com/getpaseo/paseo/pull/13691))
- Fixed file observer subscriptions becoming orphaned during concurrent unsubscribes and never retrying native watchers from polling fallback ([#13759](https://github.com/getpaseo/paseo/pull/13759) by [@feltrindavide](https://github.com/feltrindavide))
- Fixed background daemons inheriting a later-deleted launch directory and breaking spawned `paseo` commands with `ENOENT` ([#13154](https://github.com/getpaseo/paseo/pull/13154))
- Fixed partially deleted terminal worker copies staying stuck on disk when a nested file is locked ([#13667](https://github.com/getpaseo/paseo/pull/13667) by [@ykakade](https://github.com/ykakade))
- Fixed failed terminal enumeration returning an empty terminal list instead of an RPC error ([#12841](https://github.com/getpaseo/paseo/pull/12841) by [@sheng143998](https://github.com/sheng143998))
- Fixed a single queued message with an invalid session mode blocking all subsequent deliveries to that agent ([#12797](https://github.com/getpaseo/paseo/pull/12797))
- Fixed agent-scoped `list_models` returning the global catalog instead of models available in the agent's workspace ([#13728](https://github.com/getpaseo/paseo/pull/13728) by [@chanhopk](https://github.com/chanhopk))
- Fixed MCP `update_agent` and `set_agent_mode` failing with `Unknown agent` on closed agents ([#12960](https://github.com/getpaseo/paseo/pull/12960))
- Fixed quiet CLI inspections (`--quiet`) printing table field names instead of the resolved agent or schedule ID ([#13817](https://github.com/getpaseo/paseo/pull/13817) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed routed hosts staying permanently offline after their gateway host switches connections ([#12262](https://github.com/getpaseo/paseo/pull/12262))
- Fixed connected-host discovery skipping directly reached hosts that also have a saved **Via** route ([#12815](https://github.com/getpaseo/paseo/pull/12815))
- Fixed saved SSH hosts staying permanently offline after a transient SSH authentication failure ([#12031](https://github.com/getpaseo/paseo/pull/12031) by [@matchy233](https://github.com/matchy233))
- Fixed Apple Silicon MacBooks being misclassified as Server when host icon is set to **Auto** ([#13708](https://github.com/getpaseo/paseo/pull/13708) by [@TINGyu123644](https://github.com/TINGyu123644))

## 0.21.6 - 2026-12-17

### Fixed

- Fixed iOS app-switch swipes along the bottom home indicator or interrupted drawer drags freezing the sidebar overlay partially open until force-close ([#13626](https://github.com/getpaseo/paseo/pull/13626))
- Fixed Paseo failing to start when a saved workspace label has an unsupported color, falling back to the default violet color while keeping its name and assignments ([#13573](https://github.com/getpaseo/paseo/pull/13573))
- Fixed display math blocks (`$$ ... $$`) rendering as blank space in Android release builds ([#13479](https://github.com/getpaseo/paseo/pull/13479))
- Fixed text inside Markdown table cells on Android not being selectable or copyable ([#13466](https://github.com/getpaseo/paseo/pull/13466) by [@LiebeLee](https://github.com/LiebeLee))
- Fixed the Android inline composer jumping or showing a brief blank frame while growing or shrinking lines ([#13430](https://github.com/getpaseo/paseo/pull/13430))
- Fixed `Cmd+/` (or `Ctrl+/`) failing to toggle comments in the file editor for TypeScript, JavaScript, JSX/TSX, Python, Go, Rust, CSS, HTML, Markdown, YAML, and other languages ([#6076](https://github.com/getpaseo/paseo/pull/6076) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed the web and desktop slash command picker staying in place when opening or closing the Explorer sidebar moves the composer in a wide window ([#13482](https://github.com/getpaseo/paseo/pull/13482))
- Fixed the web and desktop terminal leaking palette color query replies into program input for CLIs such as Pi ([#13421](https://github.com/getpaseo/paseo/pull/13421))
- Fixed voice mode dropping spoken replies that arrive while you are talking or after a turn with an empty transcript ([#13393](https://github.com/getpaseo/paseo/pull/13393))
- Fixed Claude Code terminals with terminal agent hooks enabled staying marked as working while waiting at permission or question dialogs ([#13177](https://github.com/getpaseo/paseo/pull/13177))
- Fixed Codex web search rows in the timeline omitting the returned result titles and links ([#12246](https://github.com/getpaseo/paseo/pull/12246) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed Codex steered follow-up messages appearing twice in the timeline when the provider echo omits the client message ID ([#13571](https://github.com/getpaseo/paseo/pull/13571) by [@iqshen](https://github.com/iqshen))
- Fixed Oh My Pi (OMP) turns staying stuck in the running state when the model request stops producing events or receives an unsupported extension dialog request ([#13163](https://github.com/getpaseo/paseo/pull/13163) by [@r-moiseev](https://github.com/r-moiseev))
- Fixed OpenCode losing step context token updates on filtered responses or failed model catalog limit lookups ([#13230](https://github.com/getpaseo/paseo/pull/13230) by [@chanhopk](https://github.com/chanhopk))
- Fixed Claude Code background task notifications replacing user prompts in **Import Session** previews ([#13425](https://github.com/getpaseo/paseo/pull/13425) by [@wzh4464](https://github.com/wzh4464))
- Fixed Pi sessions with large system prompts appearing untitled in **Import Session** ([#13577](https://github.com/getpaseo/paseo/pull/13577))
- Fixed Zed installed as a Flatpak on Linux missing from **Open in editor** ([#5718](https://github.com/getpaseo/paseo/pull/5718))
- Fixed leftover archived worktree folders under Paseo's worktrees root appearing as separate entries in **Projects** suggestions ([#13330](https://github.com/getpaseo/paseo/pull/13330) by [@tic-top](https://github.com/tic-top))
- Fixed GitLab and Gitea merge request refresh failures reporting a generic CLI command failure instead of naming the unexpected response field ([#13593](https://github.com/getpaseo/paseo/pull/13593))
- Fixed `paseo run --output-schema` failing on plugin providers such as Muse that do not declare native structured-output support ([#13494](https://github.com/getpaseo/paseo/pull/13494))
- Fixed long unbroken text in plugin timeline cards overflowing past the card edge on web and desktop ([#13275](https://github.com/getpaseo/paseo/pull/13275) by [@alfred0zhu](https://github.com/alfred0zhu))
- Fixed localized plugin overviews falling back to English for regional locales when only the base language translation exists ([#13343](https://github.com/getpaseo/paseo/pull/13343) by [@sobamemil](https://github.com/sobamemil))
- Fixed evicted desktop and web workspaces staying retained in memory after hovering sidebar rows ([#13412](https://github.com/getpaseo/paseo/pull/13412))
- Fixed Paseo Desktop logging `MaxListenersExceededWarning` for browser new-tab requests when switching across more than ten retained workspaces ([#13499](https://github.com/getpaseo/paseo/pull/13499) by [@feltrindavide](https://github.com/feltrindavide))

## 0.21.5 - 2026-12-15

### Fixed

- Fixed tall agent question cards scrolling the question text out of view by making the card scroll internally with **Dismiss** and **Submit** pinned ([#13461](https://github.com/getpaseo/paseo/pull/13461))
- Fixed notices or plugin items arriving mid-stream splitting a streamed assistant reply into separate messages ([#13453](https://github.com/getpaseo/paseo/pull/13453) by [@Tong-bit-art](https://github.com/Tong-bit-art))
- Fixed Claude Code sessions failing to start on older or org-managed Claude Code binaries (< 2.1.326) by running Paseo's built-in tools in-process and skipping configured external MCP servers with a warning ([#13361](https://github.com/getpaseo/paseo/pull/13361), [#13427](https://github.com/getpaseo/paseo/pull/13427))
- Fixed OMP agents exiting mid-turn during long streamed replies by requesting delta-only message updates ([#13400](https://github.com/getpaseo/paseo/pull/13400) by [@LiebeLee](https://github.com/LiebeLee))
- Fixed closing an idle OMP session stopping the shared OMP daemon and breaking transcript persistence for other OMP sessions ([#13404](https://github.com/getpaseo/paseo/pull/13404) by [@LiebeLee](https://github.com/LiebeLee))
- Fixed plugin copy buttons failing on web UIs served over plain HTTP without the Clipboard API ([#13440](https://github.com/getpaseo/paseo/pull/13440) by [@superlikex](https://github.com/superlikex))
- Fixed the **Installed** plugins tab showing English manifest descriptions instead of localized descriptions and ignoring localized text in search ([#13344](https://github.com/getpaseo/paseo/pull/13344) by [@sobamemil](https://github.com/sobamemil))
- Removed the withdrawn Agoragentic entry from **Add provider** ([#13429](https://github.com/getpaseo/paseo/pull/13429))

## 0.21.4 - 2026-12-14

### Improved

- Started MCP-enabled Pi sessions in a single launch without a throwaway pre-probe process ([#13301](https://github.com/getpaseo/paseo/pull/13301) by [@VladimirGVP](https://github.com/VladimirGVP))
- Stopped re-reading unchanged schedule files on every scheduler tick ([#13287](https://github.com/getpaseo/paseo/pull/13287))

### Plugins

- Fixed the model picker in plugin `<AgentChat>` views staying stuck on **Loading...** after the provider catalog loads ([#13198](https://github.com/getpaseo/paseo/pull/13198) by [@NightWatcher314](https://github.com/NightWatcher314))
- Fixed plugins failing with `Unknown agent` when appending timeline items to an unloaded agent after a daemon restart ([#13273](https://github.com/getpaseo/paseo/pull/13273) by [@zwmmm](https://github.com/zwmmm))
- Fixed plugin update checks offering older registry pins or older Git default branches instead of keeping a newer installed version ([#13342](https://github.com/getpaseo/paseo/pull/13342) by [@sobamemil](https://github.com/sobamemil))
- Fixed plugin installs and updates on Windows failing with file-lock errors when moving staged plugin folders into place ([#13182](https://github.com/getpaseo/paseo/pull/13182))

### Fixed

- Fixed **Model** and other settings row summaries truncating early on Android and iOS ([#13226](https://github.com/getpaseo/paseo/pull/13226))
- Fixed cleared or stale saved provider options blocking provider switches in existing chats ([#13199](https://github.com/getpaseo/paseo/pull/13199))
- Fixed **Copy resume command** failing for custom providers that extend a built-in provider ([#13181](https://github.com/getpaseo/paseo/pull/13181) by [@liho00](https://github.com/liho00))
- Fixed web and desktop chats jumping upward when returning to a hidden tab after message history updates ([#13212](https://github.com/getpaseo/paseo/pull/13212) by [@chanhopk](https://github.com/chanhopk))
- Fixed multi-paragraph blockquotes losing their paragraph spacing while replies stream on web and desktop ([#13280](https://github.com/getpaseo/paseo/pull/13280))
- Fixed closing a tab in a split pane moving focus to another pane when the split still has other tabs ([#13274](https://github.com/getpaseo/paseo/pull/13274))
- Fixed a newly opened Paseo Desktop browser tab being overwritten when saved tabs finish loading ([#13192](https://github.com/getpaseo/paseo/pull/13192))
- Fixed the Windows installer failing to detect and close a single running Paseo process during updates ([#13299](https://github.com/getpaseo/paseo/pull/13299))
- Fixed daemon stops and updates leaving live terminal worker processes running when their socket refuses connections ([#13300](https://github.com/getpaseo/paseo/pull/13300))
- Fixed multi-second stalls when sending prompts to agents with long histories ([#13341](https://github.com/getpaseo/paseo/pull/13341) by [@sobamemil](https://github.com/sobamemil))
- Fixed resumed Claude Code sessions opting out of Claude Code's recorded system prompt when the appended prompt is unchanged ([#13170](https://github.com/getpaseo/paseo/pull/13170) by [@sj58320](https://github.com/sj58320))
- Fixed Codex omitting models returned after the first page when listing available models ([#13204](https://github.com/getpaseo/paseo/pull/13204) by [@chanhopk](https://github.com/chanhopk))
- Fixed Codex profiles sharing the same Codex home importing the same session twice or archiving it while another profile still uses it ([#13225](https://github.com/getpaseo/paseo/pull/13225) by [@chanhopk](https://github.com/chanhopk))
- Fixed Pi dropping prompts sent during `/compact` when a Pi extension adds a message as compaction ends ([#13265](https://github.com/getpaseo/paseo/pull/13265) by [@itssimon](https://github.com/itssimon))
- Fixed the Antigravity provider staying unavailable after a failed version check until the daemon restarts ([#13197](https://github.com/getpaseo/paseo/pull/13197))
- Fixed restored Antigravity sessions using CLI 1.5.15 or later dropping or merging live updates that arrive right after restore ([#10868](https://github.com/getpaseo/paseo/pull/10868) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed GitHub pull request watches never reporting passing checks when an earlier superseded run was cancelled ([#13321](https://github.com/getpaseo/paseo/pull/13321) by [@itssimon](https://github.com/itssimon))
- Fixed GitHub pull request watches failing to notify the agent when a pull request is removed from the merge queue ([#13322](https://github.com/getpaseo/paseo/pull/13322) by [@itssimon](https://github.com/itssimon))
- Fixed queued `send_agent_prompt` callers never receiving a closed notification when the recipient is archived or deleted before delivery ([#13284](https://github.com/getpaseo/paseo/pull/13284))
- Fixed retrying an idempotent agent creation without a prompt failing when a daemon restart interrupted creation after the agent was saved ([#13262](https://github.com/getpaseo/paseo/pull/13262))
- Fixed deleted workspace labels surviving client catch-up sync after being recolored or renamed only by case ([#13368](https://github.com/getpaseo/paseo/pull/13368) by [@Tong-bit-art](https://github.com/Tong-bit-art))

## 0.21.3 - 2026-12-13

- **Reopen closed tabs:** Cmd/Ctrl+Shift+T reopens the last tab you closed, and closing an agent tab shows an Undo toast. New terminal moved to Ctrl+Shift+`. ([#13152](https://github.com/getpaseo/paseo/pull/13152))
- **Unarchive from any tab:** Command Center now shows your latest archived workspaces under All and Workspaces, every archived row has an Unarchive button, and Cmd/Ctrl+Y opens Archived. ([#13176](https://github.com/getpaseo/paseo/pull/13176))
- **Smaller Android app:** The Android app download is about 37 MB smaller. ([#13167](https://github.com/getpaseo/paseo/pull/13167) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))

### Improved

- Showed a running turn as flat rows and folded it into its summary only when the turn ends ([#13166](https://github.com/getpaseo/paseo/pull/13166))
- Showed archived workspaces and agents in Command Center without waiting for each host to reply ([#13165](https://github.com/getpaseo/paseo/pull/13165))
- Stopped downloading the provider and model catalog again when a new worktree uses a catalog the app already has ([#13159](https://github.com/getpaseo/paseo/pull/13159))

### Changed

- Changed dictation to let the speech provider detect the language when no dictation language is set ([#13122](https://github.com/getpaseo/paseo/pull/13122) by [@fidelix](https://github.com/fidelix))

### Plugins

- Fixed `useComposer()` and `useComposers({ agentId })` returning different objects for the same composer ([#13168](https://github.com/getpaseo/paseo/pull/13168))

### Fixed

- Fixed finished turns staying expanded when you scrolled up while the agent worked ([#13150](https://github.com/getpaseo/paseo/pull/13150))
- Fixed archived results in Command Center moving under the cursor while you type ([#13151](https://github.com/getpaseo/paseo/pull/13151))
- Fixed the Command Center highlight flashing off on each keystroke ([#13145](https://github.com/getpaseo/paseo/pull/13145))
- Fixed the subagents popover showing raw model IDs for a moment when it opens ([#13155](https://github.com/getpaseo/paseo/pull/13155))
- Fixed desktop messages failing to send when the file of one attached image is missing ([#13115](https://github.com/getpaseo/paseo/pull/13115))
- Fixed New workspace creating a second workspace and agent when reopened while the first creation is still running ([#13077](https://github.com/getpaseo/paseo/pull/13077) by [@jasonhnd](https://github.com/jasonhnd))
- Fixed the Agent finished alert firing while a lead agent still waits for its subagents ([#13128](https://github.com/getpaseo/paseo/pull/13128) by [@TheUnlimited64](https://github.com/TheUnlimited64))
- Fixed voice mode cutting off spoken replies longer than 60 seconds on Claude Code and Pi ([#13137](https://github.com/getpaseo/paseo/pull/13137))
- Fixed Codex turns and chat history failing with "Maximum call stack size exceeded" on large generated images ([#13136](https://github.com/getpaseo/paseo/pull/13136) by [@m8928](https://github.com/m8928))
- Fixed Grok background task reminders and other hidden ACP prompts showing as user messages ([#9456](https://github.com/getpaseo/paseo/pull/9456) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed `paseo terminal send-keys` over an `ssh://` host reporting keys as sent when the terminal never received them ([#13148](https://github.com/getpaseo/paseo/pull/13148))

## 0.21.2 - 2026-12-13

- **Archived tab in Command Center:** Archived workspaces and agents now share one Command Center tab, opened from the Archived button in the sidebar footer. ([#13053](https://github.com/getpaseo/paseo/pull/13053), [#13117](https://github.com/getpaseo/paseo/pull/13117))
- **Link destinations on hover:** On desktop and web, hovering or tabbing to a chat link shows where it goes. ([#13047](https://github.com/getpaseo/paseo/pull/13047))
- **Outline for long chats:** On desktop and web, chats with more than 24 prompts get a compact outline rail with a scrollable list of prompts. ([#12895](https://github.com/getpaseo/paseo/pull/12895))

### Security

- Updated Paseo Desktop to Electron 44.12.2 for upstream security fixes and current timezone data, which also corrects times shown one hour early in America/Vancouver ([#12622](https://github.com/getpaseo/paseo/pull/12622))
- Updated `ws` to 8.23.2, `undici` to 7.30.5 and `body-parser` to 1.20.9, and moved the Docker image to Node 22.24.0 ([#12976](https://github.com/getpaseo/paseo/pull/12976))
- Updated `@modelcontextprotocol/sdk` to 1.32.2, which follows HTTP and SSE MCP redirects only within the same origin ([#12976](https://github.com/getpaseo/paseo/pull/12976))
- Built the Docker image's daemon dependencies from the repository lockfile instead of resolving them from the npm registry at build time ([#13084](https://github.com/getpaseo/paseo/pull/13084))
- Pinned the dependencies of the published `@getpaseo/*` packages to exact versions ([#12967](https://github.com/getpaseo/paseo/pull/12967))
- Required fork details from GitHub, GitLab and Gitea before checking out a pull or merge request, and looked up Gitea pull requests correctly on instances served under a sub-path ([#13068](https://github.com/getpaseo/paseo/pull/13068))
- Stopped writing OpenCode runtime setting values, including provider environment values, to the daemon log when requested settings differ from the running OpenCode server ([#13067](https://github.com/getpaseo/paseo/pull/13067))
- Stopped the daemon from starting when `PASEO_RELAY_USE_TLS` or `PASEO_RELAY_PUBLIC_USE_TLS` has an unrecognized value or `PASEO_PASSWORD` is only whitespace ([#13069](https://github.com/getpaseo/paseo/pull/13069))
- Removed the unused `/public` static file route from the daemon ([#13070](https://github.com/getpaseo/paseo/pull/13070))

### Added

- Added the usage summary to the mobile sidebar ([#13045](https://github.com/getpaseo/paseo/pull/13045))
- Added the `queue` option to `send_agent_prompt` calls from top-level MCP clients ([#12431](https://github.com/getpaseo/paseo/pull/12431) by [@djbclark](https://github.com/djbclark))

### Improved

- Showed a running turn's work in an expanded summary under the prompt, so tool call rows no longer regroup while the agent works ([#12983](https://github.com/getpaseo/paseo/pull/12983))
- Stopped re-downloading unchanged images when switching tabs, reloading the app or reopening chats and file previews ([#13005](https://github.com/getpaseo/paseo/pull/13005))

### Plugins

- Moved the exact `zod` peer dependency of `@getpaseo/plugin` from 4.4.3 to 4.6.7, the version npm installs of Paseo already run ([#9260](https://github.com/getpaseo/paseo/pull/9260) by [@Brandon168](https://github.com/Brandon168))
- Fixed plugin sidebar views on phones extending under the floating Search, Settings, More and `+` controls ([#13046](https://github.com/getpaseo/paseo/pull/13046))
- Fixed the desktop and web app freezing when a plugin's modal opens while a Paseo sheet, menu or Command Center is open ([#13076](https://github.com/getpaseo/paseo/pull/13076) by [@cat0825](https://github.com/cat0825))

### Fixed

- Fixed **Remove project** and **Archive workspace** stopping running agents without a confirmation that says so ([#13043](https://github.com/getpaseo/paseo/pull/13043))
- Fixed Enter not sending messages in narrow desktop and web windows ([#12055](https://github.com/getpaseo/paseo/pull/12055) by [@palagm](https://github.com/palagm))
- Fixed Command Center search flashing results or showing **No matches** while archived workspaces are still loading ([#12973](https://github.com/getpaseo/paseo/pull/12973))
- Fixed the chat jumping when a follow-up sent during a running turn starts a new turn ([#13058](https://github.com/getpaseo/paseo/pull/13058))
- Fixed the model button in narrow composers on iPad and desktop split panes opening a clipped model picker without Thinking or Mode controls ([#13113](https://github.com/getpaseo/paseo/pull/13113))
- Fixed agent records being left zero-filled after an OS crash or power loss, which hid those agents from the list ([#13042](https://github.com/getpaseo/paseo/pull/13042))
- Fixed Changes file actions and forge links using wrong paths in workspaces opened from a repository subdirectory or through a symlink ([#8574](https://github.com/getpaseo/paseo/pull/8574) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed Codex sleep steps missing from the chat timeline ([#13088](https://github.com/getpaseo/paseo/pull/13088))
- Fixed agents keeping the voice mode prompt and tool policy after voice mode was turned off while their provider session had closed ([#13006](https://github.com/getpaseo/paseo/pull/13006) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed Pi agents in voice mode failing to call the `speak` tool ([#13037](https://github.com/getpaseo/paseo/pull/13037))
- Fixed worktree creation failing when a worktree manager such as GitButler already copied symlinks listed in `.worktreeinclude` ([#13024](https://github.com/getpaseo/paseo/pull/13024) by [@Abulkosim](https://github.com/Abulkosim))
- Fixed the Android app crashing at random while the screen updates ([#13116](https://github.com/getpaseo/paseo/pull/13116))
- Fixed the Android app crashing when folding, unfolding or rotating the device or changing theme ([#12348](https://github.com/getpaseo/paseo/pull/12348) by [@Frostbyrne](https://github.com/Frostbyrne))
- Fixed the Android app crashing on a theme change after closing a terminal or file tab that was still loading ([#13090](https://github.com/getpaseo/paseo/pull/13090))
- Fixed the Android app crashing when sent to the background with a large workspace open ([#13092](https://github.com/getpaseo/paseo/pull/13092))
- Fixed the Android app crashing on malformed multi-touch events while scrolling a chat ([#13089](https://github.com/getpaseo/paseo/pull/13089))
- Fixed the Android app closing when a project, site or provider icon contains an invalid SVG length or path ([#12644](https://github.com/getpaseo/paseo/pull/12644))
- Fixed iOS and iPadOS direct connections to a bracketed IPv6 daemon address failing with HTTP 403 ([#12995](https://github.com/getpaseo/paseo/pull/12995) by [@Kh05ifr4nD](https://github.com/Kh05ifr4nD))
- Fixed every remote workspace browser tab failing on macOS when another `lsof` comes before `/usr/sbin/lsof` on `PATH` ([#12993](https://github.com/getpaseo/paseo/pull/12993) by [@Abulkosim](https://github.com/Abulkosim))
- Fixed some sites blocking the Desktop browser tab because its user agent named Paseo and Electron ([#12914](https://github.com/getpaseo/paseo/pull/12914) by [@drzfan](https://github.com/drzfan))

## 0.21.1 - 2026-12-11

### Fixed

- Fixed Desktop and local CLI on `0.21.0` rejecting the daemon password (and blocking passwordless daemons) when `daemon.listen` uses a non-loopback primary address, and falling back to an explicit password when `local-credential` is rejected ([#12990](https://github.com/getpaseo/paseo/pull/12990))

## 0.21.0 - 2026-12-11

- **Redesigned mobile sidebar:** The mobile sidebar scrolls as one list with bigger floating capsule controls at the bottom for Search, Settings, More, and long-press `+` recent projects. A calmer top header puts the Paseo lockup alongside one-tap Display and Hosts controls, and native phones get a full-screen Command Center and snappier Settings transitions. ([#12668](https://github.com/getpaseo/paseo/pull/12668), [#12855](https://github.com/getpaseo/paseo/pull/12855), [#12870](https://github.com/getpaseo/paseo/pull/12870), [#12872](https://github.com/getpaseo/paseo/pull/12872), [#12897](https://github.com/getpaseo/paseo/pull/12897), [#12959](https://github.com/getpaseo/paseo/pull/12959), [#12772](https://github.com/getpaseo/paseo/pull/12772))
- **Calmer desktop sidebar and layout:** Core Paseo actions step into a quiet top bar for Search and New workspace with Schedules in the footer, freeing vertical space for your workspaces and plugins. Every built-in theme uses softer three-step borders, and resizes, folds, and Explorer toggles settle in a single frame. ([#12832](https://github.com/getpaseo/paseo/pull/12832), [#12852](https://github.com/getpaseo/paseo/pull/12852), [#12885](https://github.com/getpaseo/paseo/pull/12885), [#12670](https://github.com/getpaseo/paseo/pull/12670))
- **Waiting status and heartbeats:** Agents waiting on background tasks, subagents, or pull request watches now show a Waiting state and count across the sidebar, tabs, and subagent pills. Workspace rows show quiet heartbeat counts, and an in-chat Heartbeats pill shows when the next check will run. ([#12252](https://github.com/getpaseo/paseo/pull/12252), [#12654](https://github.com/getpaseo/paseo/pull/12654), [#12611](https://github.com/getpaseo/paseo/pull/12611) by [@mb-dev](https://github.com/mb-dev))
- **Cross-workspace subagent status:** Subagent rows for agents running in another workspace or host now show their workspace, host, pull request, CI checks, and diff stats in place so you can track multi-worktree work without jumping around. ([#12705](https://github.com/getpaseo/paseo/pull/12705))
- **Archived workspaces and agents:** Recover archived workspaces straight from the docked Archived bar at the bottom of the sidebar, and reopen archived agents from each workspace menu or Command Center instead of the retired History page. ([#12569](https://github.com/getpaseo/paseo/pull/12569), [#12572](https://github.com/getpaseo/paseo/pull/12572), [#12583](https://github.com/getpaseo/paseo/pull/12583))
- **Collapsible and flat sidebar views:** Fold Pinned, Workspaces, and Archived sections, or set grouping to None for a flat workspace list sorted by Status or Status change. ([#12255](https://github.com/getpaseo/paseo/pull/12255), [#12560](https://github.com/getpaseo/paseo/pull/12560))
- **Direct New workspace launch:** Opening Paseo or a host with no active workspace now lands directly on New workspace instead of the retired four-card home screen. ([#12873](https://github.com/getpaseo/paseo/pull/12873))
- **Tool policies on every provider:** Preapprove MCP or provider tools and optionally reject unmatched prompts on every agent provider, including Pi, Antigravity, and plugin providers. ([#12531](https://github.com/getpaseo/paseo/pull/12531))
- **Required daemon plugins:** Mark critical plugins as required so the daemon refuses to start or stops cleanly if one fails to load or exits. ([#12701](https://github.com/getpaseo/paseo/pull/12701) by [@clkao](https://github.com/clkao))
- **Plugin SDK additions:** Plugins can now switch their own sidebar views, read host font scales, render project icons, send notifications from agent tools, and return cleanup functions from subscriptions. ([#12882](https://github.com/getpaseo/paseo/pull/12882), [#12883](https://github.com/getpaseo/paseo/pull/12883), [#12587](https://github.com/getpaseo/paseo/pull/12587), [#12585](https://github.com/getpaseo/paseo/pull/12585))
- **Nikus dark theme:** Bundled from a calm theme [@nikuscs](https://github.com/nikuscs) shared in Discord `#showcase`, Nikus brings warm charcoal surfaces, cream text, and muted gold accents as a built-in dark theme. ([#12813](https://github.com/getpaseo/paseo/pull/12813) by [@nikuscs](https://github.com/nikuscs))

### Security

- Restricted local-credential authentication to direct loopback and local IPC connections, rejecting local credentials on relay, Hub and non-loopback connections ([#12823](https://github.com/getpaseo/paseo/pull/12823) by [@muyeyy](https://github.com/muyeyy))
- Authenticated agent MCP requests with per-agent capability tokens instead of a shared daemon token and query parameter ([#12599](https://github.com/getpaseo/paseo/pull/12599))
- Enforced caller permission ceilings and serialized updates when connecting or updating Hub relationship permissions ([#12826](https://github.com/getpaseo/paseo/pull/12826) by [@Brandon168](https://github.com/Brandon168), [@DXlaboratory](https://github.com/DXlaboratory))
- Sent a SHA-256 key fingerprint instead of the raw daemon pairing public key during Hub enrollment ([#12825](https://github.com/getpaseo/paseo/pull/12825) by [@denis-spirin](https://github.com/denis-spirin), [@DogukanK](https://github.com/DogukanK))
- Applied daemon-state path guards to automatic and on-demand project icon lookups ([#12818](https://github.com/getpaseo/paseo/pull/12818) by [@muyeyy](https://github.com/muyeyy))
- Preserved untrusted-source provenance across retained fork pull request branches so checking out or branching off them keeps the setup approval gate active ([#12819](https://github.com/getpaseo/paseo/pull/12819) by [@freedom2132](https://github.com/freedom2132))
- Resolved bare command names on Windows strictly from `PATH` and restricted `cmd.exe` fallbacks to built-in shell commands ([#12820](https://github.com/getpaseo/paseo/pull/12820) by [@freedom2132](https://github.com/freedom2132), [@Brandon168](https://github.com/Brandon168))
- Rejected invalid upload frame sequences and verified the final uploaded file size and regular-file type on disk before confirming success ([#12711](https://github.com/getpaseo/paseo/pull/12711) by [@jasonhnd](https://github.com/jasonhnd))

### Added

- Added **Remove project** in Project settings ([#12897](https://github.com/getpaseo/paseo/pull/12897))

### Improved

- Reduced redundant Git, provider and usage subprocess calls in the daemon and bounded long-lived server caches ([#12835](https://github.com/getpaseo/paseo/pull/12835))
- Accelerated opening image-heavy chats on Android by decoding binary WebSocket payloads natively, deduplicating cached previews and reading image dimensions without full bitmap decodes on the UI thread ([#12714](https://github.com/getpaseo/paseo/pull/12714))
- Reduced background UI updates in the app shell and sidebar by isolating overlay subscriptions, lazy-mounting closed sheets and skipping sidebar work while the drawer is closed ([#12869](https://github.com/getpaseo/paseo/pull/12869), [#12867](https://github.com/getpaseo/paseo/pull/12867), [#12863](https://github.com/getpaseo/paseo/pull/12863))
- Replaced bordered sidebar empty-state cards with borderless action rows aligned to workspace rows ([#12853](https://github.com/getpaseo/paseo/pull/12853))
- Rendered the desktop sidebar Usage row at its settled height from the first frame using a skeleton placeholder while connecting, and offered Usage once in the footer ([#12598](https://github.com/getpaseo/paseo/pull/12598))
- Matched sidebar section title font weight to sidebar navigation items ([#12651](https://github.com/getpaseo/paseo/pull/12651))
- Spaced workspace row badges evenly without separator dots ([#12577](https://github.com/getpaseo/paseo/pull/12577))

### Changed

- Removed the global **History** page in favor of the sidebar **Archived** section and workspace-scoped **Archived agents**, redirecting legacy `/sessions` links to the host or workspace view ([#12583](https://github.com/getpaseo/paseo/pull/12583))

### Plugins

- Returned `{ status: "suppressed", reason: "focused" }` from `server.notifications.send` without consuming the deduplication key when the user is already viewing that agent ([#12586](https://github.com/getpaseo/paseo/pull/12586))
- Added `@types/node` to `paseo plugin init` scaffolds and a `--server-only` flag for daemon-only plugins ([#12566](https://github.com/getpaseo/paseo/pull/12566))
- Made plugin schemas and client contribution validation forward-compatible so unrecognized future fields or contributions warn and skip only the affected item ([#12874](https://github.com/getpaseo/paseo/pull/12874))
- Preserved `requirements.app` and Git `artifact.tag` in plugin registry listings, displayed `requirements.app` in the app gallery and resolved registry categories dynamically ([#12881](https://github.com/getpaseo/paseo/pull/12881))
- Anchored client plugin lifetimes, queries and active subscriptions to the host ID so plugins stay mounted across connection failovers and swaps ([#12827](https://github.com/getpaseo/paseo/pull/12827))
- Fixed the selected plugin theme falling back to the System theme on app start and disconnects while plugin catalogs load ([#6524](https://github.com/getpaseo/paseo/pull/6524) by [@truelecter](https://github.com/truelecter))
- Fixed plugin ACP providers keeping a permission request pending after the agent marks its tool call `completed` or `failed` ([#12720](https://github.com/getpaseo/paseo/pull/12720) by [@KYN4](https://github.com/KYN4))
- Fixed `Cmd+L` failing to focus an embedded `<AgentChat>` composer on a plugin screen before clicking inside it ([#12709](https://github.com/getpaseo/paseo/pull/12709) by [@omercnet](https://github.com/omercnet))

### Fixed

- Fixed **Reload agent** reporting history divergence and skipping external turns on Claude Code sessions after switching models through Paseo ([#12896](https://github.com/getpaseo/paseo/pull/12896))
- Fixed finished Claude Code background subagents ending on `SubagentHandback` staying marked as **Running** after session replay when the parent transcript has no completion notice ([#12802](https://github.com/getpaseo/paseo/pull/12802))
- Fixed Claude Code sessions forked in Claude Desktop being hidden from **Import session** or opening the parent transcript instead of their own turns ([#12773](https://github.com/getpaseo/paseo/pull/12773))
- Fixed re-importing an archived foreground session skipping newer turns added externally on disk ([#12774](https://github.com/getpaseo/paseo/pull/12774))
- Fixed `AbortSignal` listener leaks, redundant subagent HTTP polling and daemon worker out-of-memory crashes on OpenCode v2 sessions with multiple active or historical subagents ([#12828](https://github.com/getpaseo/paseo/pull/12828))
- Fixed idle runtime cleanup failing to collect settled `error`-state agents and blocking cleanup of their idle parent sessions ([#12842](https://github.com/getpaseo/paseo/pull/12842) by [@sheng143998](https://github.com/sheng143998))
- Fixed idle agents with active pull request or merge request watches appearing finished instead of showing **Waiting** status ([#12652](https://github.com/getpaseo/paseo/pull/12652))
- Fixed queued message promotions causing chat layout jumps, idle flashes and attaching the first queued message's images to later text-only messages in the same batch ([#12571](https://github.com/getpaseo/paseo/pull/12571))
- Fixed clicking a `paseo://` link to an archived agent failing to keep its tab open ([#12661](https://github.com/getpaseo/paseo/pull/12661))
- Fixed `daemon-worker` spinning at ~100% of one CPU core on Windows after a watched workspace or project directory is deleted ([#12786](https://github.com/getpaseo/paseo/pull/12786) by [@matchy233](https://github.com/matchy233))
- Fixed large working trees exceeding 250,000 entries on Windows and macOS permanently falling back to Git polling and rescanning repeatedly ([#11399](https://github.com/getpaseo/paseo/pull/11399) by [@alchemyyy](https://github.com/alchemyyy), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- Fixed Windows repositories getting duplicate `.git` metadata watchers when workspace paths differ only in letter case ([#12286](https://github.com/getpaseo/paseo/pull/12286) by [@stv1024](https://github.com/stv1024))
- Fixed `paseo daemon start` and worker restarts opening a visible console window on Windows ([#12418](https://github.com/getpaseo/paseo/pull/12418) by [@ArcticLampyrid](https://github.com/ArcticLampyrid), [@vrckstr](https://github.com/vrckstr))
- Fixed the **Files** panel hiding readable sibling entries when one item in a directory returns `EACCES` or `EPERM` ([#12388](https://github.com/getpaseo/paseo/pull/12388))
- Fixed launching Paseo Desktop with a folder path dropping or misrouting the folder before host startup and connection completed ([#12663](https://github.com/getpaseo/paseo/pull/12663) by [@matchy233](https://github.com/matchy233))
- Fixed clicking an agent's Markdown link to a file or folder path containing spaces doing nothing ([#12784](https://github.com/getpaseo/paseo/pull/12784) by [@sj58320](https://github.com/sj58320))
- Fixed clicking an image inside a Markdown table header or cell failing to open the image viewer on web and desktop ([#12808](https://github.com/getpaseo/paseo/pull/12808))
- Fixed tapping a diff line on touch web immediately dismissing the newly opened review comment sheet ([#12910](https://github.com/getpaseo/paseo/pull/12910))
- Fixed swiping left to close the mobile sidebar scrolling the sidebar list on the same touch on Android and iOS ([#12958](https://github.com/getpaseo/paseo/pull/12958))
- Fixed the tool call sheet's error output sitting behind the Android navigation bar ([#12936](https://github.com/getpaseo/paseo/pull/12936))
- Fixed question forms overwriting answers when two questions share the same header ([#12907](https://github.com/getpaseo/paseo/pull/12907) by [@puchkoff](https://github.com/puchkoff))
- Fixed settings rows crushing labels or wrapping controls prematurely on narrow mobile and desktop split-pane widths ([#12830](https://github.com/getpaseo/paseo/pull/12830))
- Fixed opening the sidebar drawer over **Settings** on compact layouts navigating back to the underlying workspace ([#12858](https://github.com/getpaseo/paseo/pull/12858))
- Fixed sidebar archive Undo toasts and selection bars jumping downward on the first frame of fade-out on Android ([#12812](https://github.com/getpaseo/paseo/pull/12812))
- Fixed the bundled `paseo` skill naming `featureValues` instead of `options` and omitting `systemPrompt` for `list_profiles` profile fields ([#12076](https://github.com/getpaseo/paseo/pull/12076) by [@puchkoff](https://github.com/puchkoff))

## 0.20.3 - 2026-12-09

### Added

- Added pinning for usage balances such as Claude extra usage, Codex credits and OpenRouter spend, with the sidebar usage summary wrapping onto a second line when they do not fit ([#12518](https://github.com/getpaseo/paseo/pull/12518))
- Added the MCP server and tool name to MCP tool calls and approval cards for Claude, Codex, OpenCode, Pi, OMP and ACP providers such as Antigravity ([#12492](https://github.com/getpaseo/paseo/pull/12492))

### Improved

- Improved Android dictation transcripts by recording in speech-recognition mode instead of voice-call mode ([#12660](https://github.com/getpaseo/paseo/pull/12660))
- Sped up opening and reloading long Claude sessions with many tool calls ([#12467](https://github.com/getpaseo/paseo/pull/12467) by [@SirisZheng](https://github.com/SirisZheng))
- Sped up Pi and OMP session listing in Import session by skipping session files from other workspaces ([#12507](https://github.com/getpaseo/paseo/pull/12507) by [@royenheart](https://github.com/royenheart))
- Kept the last usage reading on screen instead of an error while a usage source is briefly rate limited, and polled Claude usage less often ([#12346](https://github.com/getpaseo/paseo/pull/12346))

### Changed

- Changed the docked sidebar to open a workspace when you press the mouse button instead of when you release it ([#12323](https://github.com/getpaseo/paseo/pull/12323))
- Changed the `list_agents` and `list_workspaces` MCP tools to return short, searchable results from the whole host, with full workspace details in the new `inspect_workspace` tool ([#12224](https://github.com/getpaseo/paseo/pull/12224))

### Plugins

- Added `client.addChatFooterItem` so plugins can render items at the bottom of an agent chat ([#12336](https://github.com/getpaseo/paseo/pull/12336) by [@RRD-dev](https://github.com/RRD-dev), [@luoph](https://github.com/luoph))
- Fixed parent agents waking for a child's permission request that a plugin already answered ([#12625](https://github.com/getpaseo/paseo/pull/12625) by [@revitteth](https://github.com/revitteth))
- Fixed one agent's plugin notifications deduplicating or rate limiting another agent's notifications ([#12565](https://github.com/getpaseo/paseo/pull/12565))
- Fixed plugins restarting after browser Back or Forward navigation on web ([#11916](https://github.com/getpaseo/paseo/pull/11916) by [@tomgrin10](https://github.com/tomgrin10))

### Fixed

- Fixed Codex agents refusing new prompts after a Stop that Codex did not finish, and made a second Stop end the stuck Codex process ([#12505](https://github.com/getpaseo/paseo/pull/12505) by [@michaelmwu](https://github.com/michaelmwu), [@thomasvan](https://github.com/thomasvan))
- Fixed the app ignoring OS light and dark changes on web and desktop after switching back to the System theme ([#12563](https://github.com/getpaseo/paseo/pull/12563))
- Fixed opening a workspace from History or New workspace on web and desktop jumping back to the previous workspace ([#12521](https://github.com/getpaseo/paseo/pull/12521))
- Fixed display math rendering as raw TeX split into headings and lists when a line in the formula is `=` or starts with `+` ([#12556](https://github.com/getpaseo/paseo/pull/12556) by [@sj58320](https://github.com/sj58320))
- Fixed the Context window hover card staying on screen after switching tabs ([#11264](https://github.com/getpaseo/paseo/pull/11264) by [@Kel077](https://github.com/Kel077))
- Fixed long commit lists in Changes overflowing the panel instead of scrolling ([#11176](https://github.com/getpaseo/paseo/pull/11176) by [@HuyNong](https://github.com/HuyNong))
- Fixed the review `+` appearing on a pinned file header in the Changes diff ([#12272](https://github.com/getpaseo/paseo/pull/12272) by [@ykakade](https://github.com/ykakade))
- Fixed dragging a tab over a browser page in Desktop losing the drag, so dropping it there now splits the pane ([#12378](https://github.com/getpaseo/paseo/pull/12378))
- Fixed the file explorer listing symlinked folders, such as `/tmp` on macOS, as files ([#12503](https://github.com/getpaseo/paseo/pull/12503) by [@2214962083](https://github.com/2214962083))
- Fixed Add project search returning nothing until timeout when it reaches a folder whose read never returns, such as a dead network mount ([#11690](https://github.com/getpaseo/paseo/pull/11690))
- Fixed OpenCode v2 agents running Paseo tools without asking when an `ask` permission rule applies ([#12447](https://github.com/getpaseo/paseo/pull/12447))
- Fixed Codex commands that exit with a nonzero code showing `Tool call failed` instead of the exit code ([#8537](https://github.com/getpaseo/paseo/pull/8537) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed a denied Codex command or patch showing two failed rows in the chat ([#12374](https://github.com/getpaseo/paseo/pull/12374) by [@ragokan](https://github.com/ragokan))
- Fixed Codex offering a reasoning effort that the selected model does not support ([#12406](https://github.com/getpaseo/paseo/pull/12406) by [@pumpkinzomb](https://github.com/pumpkinzomb))
- Fixed reloading a Codex agent failing before its first prompt ([#12401](https://github.com/getpaseo/paseo/pull/12401) by [@Ben-Daming](https://github.com/Ben-Daming))
- Fixed archived Codex agents showing thinking `auto` instead of their saved level after their history is read ([#12459](https://github.com/getpaseo/paseo/pull/12459) by [@camerontaylor](https://github.com/camerontaylor))
- Fixed Thinking panels growing by a blank line before the next paragraph streams in ([#12385](https://github.com/getpaseo/paseo/pull/12385) by [@squizzi](https://github.com/squizzi))
- Fixed voice playback running slow and low when an OpenAI-compatible TTS server returns PCM audio at a sample rate other than 24 kHz ([#12627](https://github.com/getpaseo/paseo/pull/12627) by [@attacco](https://github.com/attacco))
- Fixed Create MR reporting a failure on self-managed GitLab instances that return merge request URLs without `/-/` ([#12597](https://github.com/getpaseo/paseo/pull/12597))
- Fixed failed worktree setup commands with large output writing huge lines to the daemon log ([#12525](https://github.com/getpaseo/paseo/pull/12525))
- Fixed archiving a worktree leaving its empty folder behind after a Git error ([#12476](https://github.com/getpaseo/paseo/pull/12476))
- Fixed February 29 schedules failing to save when the next leap day is more than a year away ([#12420](https://github.com/getpaseo/paseo/pull/12420) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed archived background and internal agents appearing in Import session ([#12352](https://github.com/getpaseo/paseo/pull/12352) by [@xluos](https://github.com/xluos))
- Fixed Import session requesting the previous page size after the search or folder changes ([#12416](https://github.com/getpaseo/paseo/pull/12416) by [@royenheart](https://github.com/royenheart))
- Fixed retired `paseo-loop` skill copies staying installed by offering to remove them when you save Choose skills ([#12475](https://github.com/getpaseo/paseo/pull/12475) by [@ragokan](https://github.com/ragokan))
- Fixed untranslated launch options, daemon stop warning and settings strings in Korean ([#12371](https://github.com/getpaseo/paseo/pull/12371) by [@abruption](https://github.com/abruption))
- Fixed failed agent creation reporting error code `unknown` instead of the specific error code ([#12485](https://github.com/getpaseo/paseo/pull/12485))

## 0.20.2 - 2026-12-08

### Fixed

- Fixed agents in supervised modes (such as Claude `auto`, `default`, or `acceptEdits`) being blocked from creating Pi or cross-provider agents through MCP tools, leaving cross-agent approval to the caller's harness while keeping self-escalation blocked ([#12446](https://github.com/getpaseo/paseo/pull/12446))

## 0.20.1 - 2026-12-07

### Fixed

- Fixed Docker installs failing to list Paseo MCP tools due to mismatched `zod` versions across published packages ([#12399](https://github.com/getpaseo/paseo/pull/12399))

## 0.20.0 - 2026-12-07

- **LaTeX math formulas:** Inline and display LaTeX math now renders by default in chats, plans, file previews and pull requests on desktop, web and mobile. ([#11966](https://github.com/getpaseo/paseo/pull/11966))
- **Fast workspace switcher:** Tap `Ctrl+Tab` (`` Alt+` `` on web) to flip to your last workspace, or hold to pick from recent workspaces in an Arc-style floating switcher. ([#12116](https://github.com/getpaseo/paseo/pull/12116))
- **Live daemon passwords:** Set, change or remove a daemon password from Devices or the CLI without restarting, and re-enter a rotated password without leaving your workspace. ([#11892](https://github.com/getpaseo/paseo/pull/11892), [#11895](https://github.com/getpaseo/paseo/pull/11895))
- **Command Center sub-lists:** Drill into dedicated lists for models, profiles, files and themes from Command Center without accidentally triggering them during search. ([#12115](https://github.com/getpaseo/paseo/pull/12115), [#12215](https://github.com/getpaseo/paseo/pull/12215), [#12235](https://github.com/getpaseo/paseo/pull/12235))
- **Plugin keyboard shortcuts:** Plugins can now register keyboard shortcuts alongside built-in shortcuts, with collision warnings in Shortcuts settings and shortcut badges in Command Center. ([#12122](https://github.com/getpaseo/paseo/pull/12122))
- **Compressed remote connections:** Large WebSocket frames now compress automatically and protected relay traffic uses binary framing, cutting sync and diff bandwidth by up to 80%. ([#12117](https://github.com/getpaseo/paseo/pull/12117), [#12114](https://github.com/getpaseo/paseo/pull/12114), [#12134](https://github.com/getpaseo/paseo/pull/12134))
- **Faster app startup:** Cold launch evaluates only first-screen code and loads web locales, icons, Mermaid diagrams, terminal and file panels on demand, cutting over 8 MiB from the web entry bundle. ([#12151](https://github.com/getpaseo/paseo/pull/12151), [#10494](https://github.com/getpaseo/paseo/pull/10494), [#12152](https://github.com/getpaseo/paseo/pull/12152), [#12153](https://github.com/getpaseo/paseo/pull/12153), [#12154](https://github.com/getpaseo/paseo/pull/12154), [#12155](https://github.com/getpaseo/paseo/pull/12155) by [@maci0](https://github.com/maci0))
- **Oh My Pi usage:** Oh My Pi now has its own usage source, adding quota reporting for broker-backed accounts and stopping duplicate Claude usage polling. ([#12231](https://github.com/getpaseo/paseo/pull/12231))
- **Plugin chats and HTML:** Plugins can now embed live agent conversations with `<AgentChat>` and render sandboxed interactive HTML with `<HtmlFrame>`. ([#9602](https://github.com/getpaseo/paseo/pull/9602), [#11943](https://github.com/getpaseo/paseo/pull/11943) by [@tomgrin10](https://github.com/tomgrin10), [@Brandon168](https://github.com/Brandon168))

### Breaking

- Claude Code sessions with MCP servers now require [Claude Code 2.1.326 or later](https://paseo.sh/docs/supported-providers/claude-code) so MCP credentials are sent over stdin instead of launch arguments, and older versions are rejected until updated ([#11911](https://github.com/getpaseo/paseo/pull/11911))

### Security

- Enforced caller lineage, cross-provider mode ceilings and reserved `paseo.*` label rules on agent MCP tools so agents cannot approve their own permissions or escalate privilege ([#11862](https://github.com/getpaseo/paseo/pull/11862))
- Scoped desktop browser automation tabs, file uploads, host routing and browser profile partitions strictly to the active host and workspace ([#11893](https://github.com/getpaseo/paseo/pull/11893))
- Unified link opening with in-app `paseo://` routing, per-scheme confirmation for custom app protocols and hard blocks on `javascript:`, `data:` and `file:` schemes ([#12083](https://github.com/getpaseo/paseo/pull/12083))
- Verified downloaded local speech model archives against pinned SHA-256 digests and exact file sizes before extraction ([#12091](https://github.com/getpaseo/paseo/pull/12091))
- Pinned direct runtime dependencies in published `@getpaseo/cli` and `@getpaseo/server` packages to exact lockfile versions ([#12113](https://github.com/getpaseo/paseo/pull/12113))

### Added

- Added a **Manage hosts** action in the sidebar host switcher to open **Settings → Hosts** directly ([#12347](https://github.com/getpaseo/paseo/pull/12347))
- Added account usage and quota details to `list_profiles` and extended OpenRouter usage matching to Pi and Oh My Pi ([#12112](https://github.com/getpaseo/paseo/pull/12112))

### Improved

- Prioritized visible, pinned and recent sidebar workspaces so Git status and pull request badges load sooner after daemon startup ([#12339](https://github.com/getpaseo/paseo/pull/12339))
- Showed daemon-observed peer IP addresses and accurate device types in **Settings → Devices**, replacing raw permission pills with plain access summaries ([#11902](https://github.com/getpaseo/paseo/pull/11902))
- Smart-filled host, port, SSL and password fields when pasting a `host:port` or URI into the Direct connection form ([#12099](https://github.com/getpaseo/paseo/pull/12099))
- Improved hover, selection and focus-border contrast in Pure Black, Light and plugin themes ([#12095](https://github.com/getpaseo/paseo/pull/12095), [#12094](https://github.com/getpaseo/paseo/pull/12094))
- Updated segmented controls to a single-row scrollable pill track and unified form text inputs ([#12089](https://github.com/getpaseo/paseo/pull/12089), [#12098](https://github.com/getpaseo/paseo/pull/12098))
- Tightened New Tab launcher spacing and merged parameterless plugin workspace panels into the main tab group ([#12327](https://github.com/getpaseo/paseo/pull/12327))
- Contained workspace panel render errors inside the affected panel with an inline Retry action instead of crashing the whole app ([#11338](https://github.com/getpaseo/paseo/pull/11338))

### Changed

- Changed new worktrees without an explicit base branch to start from and compare against the repository's remote-tracking default branch instead of a stale local branch ([#12128](https://github.com/getpaseo/paseo/pull/12128) by [@ortschun](https://github.com/ortschun))

### Plugins

- Enabled plugins on packaged macOS Desktop builds to load native `.node` addons via a dedicated Plugin Helper ([#11958](https://github.com/getpaseo/paseo/pull/11958))
- Added localized plugin store screenshots via `translations.<locale>.media` in the app gallery and on paseo.sh ([#12210](https://github.com/getpaseo/paseo/pull/12210))
- Added author-defined Zod `params` schemas and `identity` keys to workspace and agent panels so plugins can open keyed tabs or retarget them in place ([#12026](https://github.com/getpaseo/paseo/pull/12026))
- Added `tab.setTitle` so mounted workspace, agent and file panels can update their tab title at runtime ([#12020](https://github.com/getpaseo/paseo/pull/12020))
- Added `openScreen` to plugin panel and screen props for navigating to another screen in the same plugin ([#12021](https://github.com/getpaseo/paseo/pull/12021))
- Added declarative `addComposerPillItem` and `<ComposerPill>`, passed `workspaceId` and `agentId` to composer pill popovers, and kept `usePanelTab` setters stable ([#12019](https://github.com/getpaseo/paseo/pull/12019), [#12212](https://github.com/getpaseo/paseo/pull/12212))
- Added optional `minWidth` to workspace, agent and file panels in the desktop Explorer ([#12084](https://github.com/getpaseo/paseo/pull/12084))
- Changed plugin popovers to a raw bounded canvas so plugins own their scrolling, padding and pinned footers ([#12088](https://github.com/getpaseo/paseo/pull/12088))
- Changed Git plugin installs and updates to use filtered clones so repositories with large history files do not time out ([#11980](https://github.com/getpaseo/paseo/pull/11980), [#11999](https://github.com/getpaseo/paseo/pull/11999) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed plugin screens, panels and file panels drawing bottom content behind the Android system navigation bar ([#12079](https://github.com/getpaseo/paseo/pull/12079))
- Fixed compact plugin popover sheets pushing footer controls below the viewport when resized ([#12186](https://github.com/getpaseo/paseo/pull/12186))
- Fixed links opened by desktop plugins spawning bare Electron popups instead of opening in the system browser ([#11951](https://github.com/getpaseo/paseo/pull/11951) by [@Brandon168](https://github.com/Brandon168))
- Fixed **Collapse turns** failing to fold turns whose tool calls and reasoning were replaced by a timeline plugin ([#11974](https://github.com/getpaseo/paseo/pull/11974))
- Fixed plugin attachment source menu labels and picker states staying in English across non-English locales ([#11744](https://github.com/getpaseo/paseo/pull/11744) by [@iicdii](https://github.com/iicdii))
- Fixed plugin reloads terminating running agent background work instead of deferring session reopen until the work finishes ([#11938](https://github.com/getpaseo/paseo/pull/11938) by [@Zayooo00](https://github.com/Zayooo00))
- Fixed failed plugin update saves leaving the new candidate running while listing the previous plugin ([#12197](https://github.com/getpaseo/paseo/pull/12197))
- Fixed idle resumable ACP plugin sessions entering an error state instead of closing cleanly ([#11376](https://github.com/getpaseo/paseo/pull/11376) by [@geoqiao](https://github.com/geoqiao))
- Fixed failed plugin provider session closes leaving agents wedged with `Unknown provider session` ([#12304](https://github.com/getpaseo/paseo/pull/12304))
- Fixed replayed plugin child sessions overwriting later runs when a provider reuses child IDs ([#11442](https://github.com/getpaseo/paseo/pull/11442) by [@suniceman](https://github.com/suniceman))
- Fixed slow plugin RPC warnings and timeouts omitting the plugin ID and method name ([#12284](https://github.com/getpaseo/paseo/pull/12284) by [@stv1024](https://github.com/stv1024), [@jamescordrey-ops](https://github.com/jamescordrey-ops))

### Fixed

- Fixed Electron windows becoming undraggable from the title bar when content scrolls, browser tabs are parked or the window narrows on Windows ([#11830](https://github.com/getpaseo/paseo/pull/11830) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed pressing `Page Down` inside a desktop chat draft shifting the workspace pane 12 pixels left ([#11983](https://github.com/getpaseo/paseo/pull/11983))
- Fixed desktop overriding `keepRunningAfterQuit` on every launch when `desktop-settings.json` lacked the migration flag ([#11984](https://github.com/getpaseo/paseo/pull/11984))
- Fixed Chromium apps launched from Linux Desktop grouping under Paseo's window identity ([#12040](https://github.com/getpaseo/paseo/pull/12040))
- Fixed middle-clicking inside fullscreen mouse-tracking terminal apps on Linux Desktop pasting twice ([#12025](https://github.com/getpaseo/paseo/pull/12025))
- Fixed dragging a zoomed image preview on web and desktop starting a browser image drag instead of panning ([#12247](https://github.com/getpaseo/paseo/pull/12247))
- Fixed zoomed image previews showing a grab cursor when the image still fits inside the viewport ([#11778](https://github.com/getpaseo/paseo/pull/11778) by [@puchkoff](https://github.com/puchkoff))
- Fixed high-resolution images appearing blurry when pinch-zoomed on Android ([#11989](https://github.com/getpaseo/paseo/pull/11989))
- Fixed closing a composer modal while navigating to Settings leaving an invisible backdrop blocking clicks ([#12156](https://github.com/getpaseo/paseo/pull/12156))
- Fixed hovered tooltips on web and desktop staying stranded after their scroll container scrolls ([#12322](https://github.com/getpaseo/paseo/pull/12322) by [@danberindei](https://github.com/danberindei))
- Fixed stray keyboard focus outlines on overlay containers, backdrops and composite picker rows on web and desktop ([#12214](https://github.com/getpaseo/paseo/pull/12214))
- Fixed hover-revealed controls staying hidden and sidebar taps opening hover cards on touch-first wide browsers such as iPad Safari ([#12145](https://github.com/getpaseo/paseo/pull/12145))
- Fixed the context details sheet opening behind the software keyboard on phones ([#12307](https://github.com/getpaseo/paseo/pull/12307) by [@mb-dev](https://github.com/mb-dev))
- Fixed pasted or dictated text starting with `I` or `M` on iOS attaching as a `.tiff` image instead of inserting text ([#11232](https://github.com/getpaseo/paseo/pull/11232) by [@suniceman](https://github.com/suniceman))
- Fixed overflowing workspace tabs on web and desktop ignoring vertical mouse-wheel scrolling ([#12061](https://github.com/getpaseo/paseo/pull/12061) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed newly opened or keyboard-selected workspace tabs staying scrolled out of view when the tab strip overflows ([#12203](https://github.com/getpaseo/paseo/pull/12203))
- Fixed auto-opened workspace agent tabs appearing in random ID order instead of creation order ([#9451](https://github.com/getpaseo/paseo/pull/9451) by [@dinhphieu](https://github.com/dinhphieu))
- Fixed the desktop agent tab context menu truncating labels at larger font sizes ([#12221](https://github.com/getpaseo/paseo/pull/12221) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed renaming a terminal tab from its context menu leaving the close button stuck visible ([#12003](https://github.com/getpaseo/paseo/pull/12003) by [@JrDw0](https://github.com/JrDw0))
- Fixed **Mark as read** and **Mark as unread** in the workspace sidebar menu staying in English across non-English locales ([#12332](https://github.com/getpaseo/paseo/pull/12332) by [@michaelmwu](https://github.com/michaelmwu))
- Fixed the sidebar **Display preferences** filter popover overflowing past the bottom of the window without scrolling ([#11386](https://github.com/getpaseo/paseo/pull/11386) by [@JrDw0](https://github.com/JrDw0))
- Fixed the sidebar multi-select toast wrapping its close button onto a second line on narrow sidebars ([#11274](https://github.com/getpaseo/paseo/pull/11274) by [@matchy233](https://github.com/matchy233))
- Fixed the workspace archive Undo toast jumping back to its old position while fading out ([#12296](https://github.com/getpaseo/paseo/pull/12296))
- Fixed clicking a browser notification from the web app failing to focus the browser window ([#11445](https://github.com/getpaseo/paseo/pull/11445) by [@suniceman](https://github.com/suniceman))
- Fixed pressing `Space` on the **Use SSL** checkbox in Direct connection failing to toggle it on web ([#11477](https://github.com/getpaseo/paseo/pull/11477) by [@suniceman](https://github.com/suniceman))
- Fixed replies that finished during a relay disconnect staying stuck in a streaming state after reconnecting ([#11970](https://github.com/getpaseo/paseo/pull/11970))
- Fixed daemon restarts mid-turn reverting an agent's last prompt timestamp to the previous turn ([#12011](https://github.com/getpaseo/paseo/pull/12011) by [@babo-jeonguk](https://github.com/babo-jeonguk))
- Fixed agent-finished notifications repeating an earlier turn's reply when a turn ends with no new text ([#12014](https://github.com/getpaseo/paseo/pull/12014))
- Fixed agent notification previews stripping underscores inside identifiers and filenames ([#12293](https://github.com/getpaseo/paseo/pull/12293) by [@xunWhale](https://github.com/xunWhale), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- Fixed spaced single tildes such as `` `10:00` ~ `12:00` `` rendering as strikethrough in Markdown ([#11824](https://github.com/getpaseo/paseo/pull/11824) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed bare file paths next to CJK and fullwidth punctuation including the trailing punctuation in the link ([#11421](https://github.com/getpaseo/paseo/pull/11421) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed new workspaces started with an image-only message skipping automatic workspace naming ([#11233](https://github.com/getpaseo/paseo/pull/11233) by [@suniceman](https://github.com/suniceman), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- Fixed workspaces whose root agent was handed off from another host showing as Done while still running ([#12166](https://github.com/getpaseo/paseo/pull/12166) by [@axsuul](https://github.com/axsuul))
- Fixed renaming a closed agent not broadcasting the new title to other connected clients ([#11856](https://github.com/getpaseo/paseo/pull/11856) by [@xilinshancun](https://github.com/xilinshancun))
- Fixed stopping a Claude agent right after sending a prompt settling the turn as an error instead of canceled ([#10029](https://github.com/getpaseo/paseo/pull/10029) by [@Huyvux12](https://github.com/Huyvux12))
- Fixed completed Claude questions showing raw JSON instead of the question and selected answer ([#12068](https://github.com/getpaseo/paseo/pull/12068))
- Fixed finished Codex background commands appending a duplicate row instead of updating the original tool row ([#11934](https://github.com/getpaseo/paseo/pull/11934))
- Fixed importing an idle Codex session overriding its saved model, reasoning effort and Plan mode ([#12167](https://github.com/getpaseo/paseo/pull/12167) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed follow-up Codex turns failing with a missing model error after clearing the agent's model preference ([#12067](https://github.com/getpaseo/paseo/pull/12067))
- Fixed Codex **Auto-review** mode disappearing when the Codex version probe timed out during daemon startup ([#11865](https://github.com/getpaseo/paseo/pull/11865))
- Fixed OpenCode v2 compaction missing the prompt cache by filtering unused bridge tools during compaction ([#12048](https://github.com/getpaseo/paseo/pull/12048))
- Fixed OpenCode v1 session resumes appending duplicate copies of permission rules on every restart ([#12232](https://github.com/getpaseo/paseo/pull/12232) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed OpenCode `build` and `plan` agents with custom colors failing MCP permission-ceiling checks ([#12182](https://github.com/getpaseo/paseo/pull/12182) by [@matchy233](https://github.com/matchy233))
- Fixed idle OpenCode runtimes failing to clean up after a worktree directory was removed ([#12043](https://github.com/getpaseo/paseo/pull/12043))
- Fixed idle cleanup failing to release Pi runtimes after their Pi process exits ([#12337](https://github.com/getpaseo/paseo/pull/12337) by [@VladimirGVP](https://github.com/VladimirGVP))
- Fixed browser screenshots captured by Oh My Pi agents not appearing in conversations ([#12058](https://github.com/getpaseo/paseo/pull/12058))
- Fixed **Append system prompt** overriding an Oh My Pi workspace's own `APPEND_SYSTEM.md` ([#12037](https://github.com/getpaseo/paseo/pull/12037) by [@omercnet](https://github.com/omercnet))
- Fixed Oh My Pi startup failures stalling provider probes until the readiness timeout expired ([#11738](https://github.com/getpaseo/paseo/pull/11738))
- Fixed reopened Oh My Pi chats showing unsupported `credential_pin` history rows ([#9595](https://github.com/getpaseo/paseo/pull/9595) by [@gtoxlili](https://github.com/gtoxlili))
- Fixed reopening a saved Oh My Pi chat replacing the last turn's duration with the reload time ([#12257](https://github.com/getpaseo/paseo/pull/12257) by [@Khang5687](https://github.com/Khang5687))
- Fixed Pi and Oh My Pi model pickers truncating model names containing a colon inside square brackets ([#12291](https://github.com/getpaseo/paseo/pull/12291) by [@ilteoood](https://github.com/ilteoood))
- Fixed constrained agents being refused when launching Antigravity subagents within their permission ceiling ([#12174](https://github.com/getpaseo/paseo/pull/12174) by [@matchy233](https://github.com/matchy233))
- Fixed an oversized ACP stdout line crashing the daemon worker instead of failing only the affected session ([#11894](https://github.com/getpaseo/paseo/pull/11894))
- Fixed canceling a hung ACP subprocess on Windows deadlocking when child processes kept stdio pipes open ([#12216](https://github.com/getpaseo/paseo/pull/12216) by [@igayowai](https://github.com/igayowai))
- Fixed ACP web search rows dropping their search queries and results ([#10835](https://github.com/getpaseo/paseo/pull/10835) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed Cursor ACP models with both a thinking toggle and effort levels showing only Off and On ([#11444](https://github.com/getpaseo/paseo/pull/11444) by [@suniceman](https://github.com/suniceman))
- Fixed ACP discovery logging `Method not found` errors for vendor notifications ([#11434](https://github.com/getpaseo/paseo/pull/11434) by [@suniceman](https://github.com/suniceman))
- Fixed **Import Session** showing warnings for built-in provider CLIs that were never installed ([#12226](https://github.com/getpaseo/paseo/pull/12226) by [@dsingal0](https://github.com/dsingal0), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- Fixed provider CLI versions showing raw ANSI escape codes when a CLI styles its `--version` output ([#10616](https://github.com/getpaseo/paseo/pull/10616) by [@neihyud](https://github.com/neihyud))
- Fixed local Claude and Codex usage cards disappearing when configured with harmless extra CLI flags ([#11963](https://github.com/getpaseo/paseo/pull/11963))
- Fixed expired Z.ai keys showing "No active coding plan" instead of a rejected login error ([#11208](https://github.com/getpaseo/paseo/pull/11208) by [@suniceman](https://github.com/suniceman))
- Fixed local speech dictation and TTS failing on Windows when the Paseo home or models path contains non-ASCII characters ([#12241](https://github.com/getpaseo/paseo/pull/12241))
- Fixed local speech worker crash hints pointing Linux and Windows users to macOS DiagnosticReports ([#11219](https://github.com/getpaseo/paseo/pull/11219) by [@suniceman](https://github.com/suniceman))
- Fixed an unreachable connected host crashing the macOS daemon in a reconnect loop ([#12120](https://github.com/getpaseo/paseo/pull/12120) by [@hellozhangran](https://github.com/hellozhangran))
- Fixed interrupted background Git fetches leaving orphaned `tmp_pack_*` files and timed-out Windows Git commands leaking child processes ([#12305](https://github.com/getpaseo/paseo/pull/12305))
- Fixed buffered pull request and merge request watch updates being lost across daemon restarts ([#12318](https://github.com/getpaseo/paseo/pull/12318))
- Fixed `paseo daemon stop` hanging for 10 seconds when a remote WebSocket peer stops responding ([#11880](https://github.com/getpaseo/paseo/pull/11880))
- Fixed Linux and macOS daemon startup and shutdown stalling 3 seconds per undeletable terminal worker copy ([#10104](https://github.com/getpaseo/paseo/pull/10104) by [@cxroop](https://github.com/cxroop))
- Fixed the Linux file watcher reporting phantom child deletes when a watched directory is deleted ([#9289](https://github.com/getpaseo/paseo/pull/9289) by [@maci0](https://github.com/maci0))
- Fixed Windows workspace headers staying stuck on **Push** after editing tracked files until manually refreshed ([#3891](https://github.com/getpaseo/paseo/pull/3891) by [@kueronya](https://github.com/kueronya))
- Fixed commit file lists misparsing literal filenames containing `=>` as Git renames ([#11480](https://github.com/getpaseo/paseo/pull/11480) by [@suniceman](https://github.com/suniceman), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- Fixed checkout diff requests on non-Git directories returning `UNKNOWN` instead of `NOT_GIT_REPO` ([#11940](https://github.com/getpaseo/paseo/pull/11940))
- Fixed an expired secondary GitHub CLI login breaking pull request features for the active GitHub Enterprise account ([#11937](https://github.com/getpaseo/paseo/pull/11937))
- Fixed Gitea and Forgejo pull request polling triggering `429` rate limits across multiple worktrees ([#12004](https://github.com/getpaseo/paseo/pull/12004) by [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- Fixed Paseo agent MCP tools rejecting unique 7-character short agent IDs from `paseo ls` and `list_agents` ([#11920](https://github.com/getpaseo/paseo/pull/11920) by [@qwertyzhu](https://github.com/qwertyzhu))
- Fixed `paseo logs --follow` hanging silently after the daemon disconnects instead of exiting with an error ([#11479](https://github.com/getpaseo/paseo/pull/11479) by [@suniceman](https://github.com/suniceman))
- Fixed `paseo logs -f` printing duplicate tool-call rows when status updates render identical text ([#11443](https://github.com/getpaseo/paseo/pull/11443) by [@suniceman](https://github.com/suniceman), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- Fixed `paseo logs` and transcript summaries printing `[Compacted]` twice for one compaction ([#12289](https://github.com/getpaseo/paseo/pull/12289) by [@Eapp1e](https://github.com/Eapp1e))
- Fixed `paseo permit ls` showing `-` instead of the question for Pi selection prompts ([#11954](https://github.com/getpaseo/paseo/pull/11954))
- Fixed CLI commands and `paseo daemon status` timing out on slow relay connections ([#11449](https://github.com/getpaseo/paseo/pull/11449) by [@suniceman](https://github.com/suniceman))
- Fixed `paseo worktree create --cwd` and `paseo clone --dir` resolving relative paths from the local daemon's directory instead of the caller's ([#11870](https://github.com/getpaseo/paseo/pull/11870), [#11901](https://github.com/getpaseo/paseo/pull/11901) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed `paseo agent ls`, `paseo agent inspect` and `paseo worktree ls` corrupting sibling paths sharing the home directory prefix into invalid `~` paths ([#11906](https://github.com/getpaseo/paseo/pull/11906), [#11918](https://github.com/getpaseo/paseo/pull/11918) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed `paseo script` failing to find workspaces past the first 200 on hosts with many active workspaces ([#11873](https://github.com/getpaseo/paseo/pull/11873) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed Nix package builds skipping `patches/` and breaking web bundling ([#12199](https://github.com/getpaseo/paseo/pull/12199))

## 0.19.3 - 2026-12-06

### Fixed

- Fixed agents repeatedly waking each other with finish notifications when both wait for each other to finish ([#11969](https://github.com/getpaseo/paseo/pull/11969))

## 0.19.2 - 2026-12-05

### Fixed

- Fixed OpenCode v2 skills picked inline, with attachments, or while a turn is running being sent as literal `/skill` text instead of loading the skill ([#12142](https://github.com/getpaseo/paseo/pull/12142))
- Fixed Codex skills picked inline, with attachments, or while a turn is running not loading ([#12143](https://github.com/getpaseo/paseo/pull/12143))
- Fixed Desktop image attachments disappearing across multiple windows, tab switches, and queued follow-up sends ([#12082](https://github.com/getpaseo/paseo/pull/12082))

## 0.19.1 - 2026-12-03

### Changed

- Changed agent messages and subagent finish notifications to default to `steer`, falling back to `queue` on providers that cannot steer mid-turn instead of interrupting the active turn ([#11915](https://github.com/getpaseo/paseo/pull/11915))

### Fixed

- Fixed direct `steer` and `interrupt` prompts clearing queued messages and finish notifications from the queue ([#11915](https://github.com/getpaseo/paseo/pull/11915))
- Fixed queued message batches being dropped instead of held after transient dispatch errors or run-start timeouts ([#11915](https://github.com/getpaseo/paseo/pull/11915))
- Fixed parent agents missing the follow-up completion notice when Claude runs a queued steer as a separate turn ([#11872](https://github.com/getpaseo/paseo/pull/11872))

## 0.19.0 - 2026-12-03

- **Switch providers mid-chat:** Switch a chat to another provider and keep the conversation, with chat history now stored on the host. ([#11410](https://github.com/getpaseo/paseo/pull/11410))
- **Queue survives restarts:** Queued messages now live on the host, so they survive app reloads, device switches and daemon restarts. ([#11424](https://github.com/getpaseo/paseo/pull/11424), [#11566](https://github.com/getpaseo/paseo/pull/11566), [#11740](https://github.com/getpaseo/paseo/pull/11740))
- **One switch for agent tools:** Agent tools now sit behind one Enable tools setting with orchestration, schedules, PR watching and browser groups, and are on by default. ([#11189](https://github.com/getpaseo/paseo/pull/11189))
- **Connected devices list:** Settings → Devices now shows which clients and hosts are connected and what each one can access. ([#11209](https://github.com/getpaseo/paseo/pull/11209))
- **Plugin scorecards:** Plugin pages in the app and on paseo.sh show a scorecard, update history, related plugins and sponsor links. ([#11563](https://github.com/getpaseo/paseo/pull/11563), [#11674](https://github.com/getpaseo/paseo/pull/11674), [#11691](https://github.com/getpaseo/paseo/pull/11691))
- **Plugin approval prompt:** The app now asks once per host before it runs a plugin's code, and a General setting turns the prompt off. ([#11717](https://github.com/getpaseo/paseo/pull/11717))
- **Share services through tunnels:** Share a running workspace service at a public URL from the Scripts menu, and dev servers keep their live-reload connections. Services now open at `localhost:<port>`, and `*.localhost` service URLs are removed. ([#11490](https://github.com/getpaseo/paseo/pull/11490))
- **Lower CPU while agents run:** Running agents use far less CPU, GPU and battery, with lighter status rings, loaders and tool-call animations. ([#11456](https://github.com/getpaseo/paseo/pull/11456), [#11474](https://github.com/getpaseo/paseo/pull/11474), [#11564](https://github.com/getpaseo/paseo/pull/11564), [#11586](https://github.com/getpaseo/paseo/pull/11586), [#11591](https://github.com/getpaseo/paseo/pull/11591) by [@djbclark](https://github.com/djbclark), [@luoph](https://github.com/luoph), [@mariotaku](https://github.com/mariotaku))
- **Steadier streaming replies:** Streaming replies show their final formatting as they arrive, and long replies no longer get slower to render as they grow. ([#11572](https://github.com/getpaseo/paseo/pull/11572), [#11582](https://github.com/getpaseo/paseo/pull/11582) by [@luoph](https://github.com/luoph))
- **Faster mobile launch:** The mobile app shows your last workspace sooner after a cold launch, about 0.7 seconds on Android. ([#11390](https://github.com/getpaseo/paseo/pull/11390) by [@luoph](https://github.com/luoph), [@maci0](https://github.com/maci0))
- **Desktop browser profiles:** Desktop browser tabs can use separate colored profiles, so you can stay signed in to two accounts on one site. ([#10357](https://github.com/getpaseo/paseo/pull/10357), [#11772](https://github.com/getpaseo/paseo/pull/11772) by [@clkao](https://github.com/clkao))
- **Swipe away the iOS keyboard:** Drag the chat down to hide the iOS keyboard, and chat controls now work on the first tap while it is open. ([#11625](https://github.com/getpaseo/paseo/pull/11625))

### Breaking

- Paseo CLI and daemon now require Node.js 22.16.0 or later ([#11410](https://github.com/getpaseo/paseo/pull/11410))
- Relay connections now require [protected end-to-end encryption](https://paseo.sh/docs/security) by default, so apps older than 0.13.0 cannot connect through the relay ([#11864](https://github.com/getpaseo/paseo/pull/11864))

### Security

- Denied camera, microphone, location, notification and device access to pages in the desktop browser by default ([#11837](https://github.com/getpaseo/paseo/pull/11837))
- Blocked client file access to the daemon's own state in the Paseo home directory, and warned when a saved host's daemon key changes ([#11452](https://github.com/getpaseo/paseo/pull/11452))
- Restricted loopback origin matching to `localhost`, `127.0.0.1` and `::1` for daemon WebSocket and HTTP requests ([#11686](https://github.com/getpaseo/paseo/pull/11686))
- Stopped images in pull request comments and reviews from loading files from the host ([#11699](https://github.com/getpaseo/paseo/pull/11699))
- Stopped `.worktreeinclude` from copying local files into worktrees from fork pull requests ([#11709](https://github.com/getpaseo/paseo/pull/11709))
- Rejected schedule IDs that point outside the schedules directory ([#11727](https://github.com/getpaseo/paseo/pull/11727))

### Added

- Added Antigravity quota to Usage, refreshed only when you select Refresh ([#11585](https://github.com/getpaseo/paseo/pull/11585))
- Added conversation-only rewind for OpenCode v2 agents ([#11675](https://github.com/getpaseo/paseo/pull/11675))
- Added desktop browser tabs for workspaces on hosts connected through another host ([#11561](https://github.com/getpaseo/paseo/pull/11561))
- Added `paseo hub run` to start Hub manual triggers from the terminal ([#11408](https://github.com/getpaseo/paseo/pull/11408))
- Added Claude Enterprise monthly spend to the Usage card and sidebar summary ([#11514](https://github.com/getpaseo/paseo/pull/11514) by [@vivekkalyan](https://github.com/vivekkalyan))
- Added Spend credits amounts for Codex individual spend limits ([#11702](https://github.com/getpaseo/paseo/pull/11702) by [@vivekkalyan](https://github.com/vivekkalyan))

### Improved

- Opened chats faster by skipping Markdown preparation for replies without workspace links ([#11327](https://github.com/getpaseo/paseo/pull/11327))
- Reduced work on each workspace switch by updating Git actions only for the visible workspace ([#11332](https://github.com/getpaseo/paseo/pull/11332))
- Stopped the sidebar re-rendering on agent updates that change only token usage ([#11565](https://github.com/getpaseo/paseo/pull/11565) by [@jl97mcad](https://github.com/jl97mcad))
- Released hidden workspace composers after ten minutes during repeated workspace switches ([#11613](https://github.com/getpaseo/paseo/pull/11613) by [@js2me](https://github.com/js2me))
- Kept typing responsive in long multiline drafts ([#11418](https://github.com/getpaseo/paseo/pull/11418))
- Served the desktop app's web UI with Brotli and gzip compression instead of an uncompressed 25 MB bundle ([#10635](https://github.com/getpaseo/paseo/pull/10635) by [@djbclark](https://github.com/djbclark))
- Changed chat loading to one steady spinner that reveals the chat and composer together, without an Updating messages flash ([#11575](https://github.com/getpaseo/paseo/pull/11575))
- Kept the Restoring screen up until a restored workspace is ready ([#11486](https://github.com/getpaseo/paseo/pull/11486))
- Resized the mobile app icon to match other Home Screen icons, with Android themed icons and iOS Liquid Glass ([#11851](https://github.com/getpaseo/paseo/pull/11851))
- Showed a spinner on a worktree row while archive checks for uncommitted changes ([#11519](https://github.com/getpaseo/paseo/pull/11519), [#11574](https://github.com/getpaseo/paseo/pull/11574) by [@cxroop](https://github.com/cxroop))
- Showed each host's icon with a status dot on host selectors ([#11568](https://github.com/getpaseo/paseo/pull/11568))
- Sent the prompt with hardware-keyboard Return on iPhone, as on iPad ([#11537](https://github.com/getpaseo/paseo/pull/11537))
- Replaced the Direct connection Advanced field with a Form and URI switch, so a pasted `tcp://` URI connects in one tap ([#11402](https://github.com/getpaseo/paseo/pull/11402) by [@thecardcheat](https://github.com/thecardcheat))

### Changed

- Changed archiving to keep a worktree that has uncommitted changes unless you confirm removal ([#11430](https://github.com/getpaseo/paseo/pull/11430))
- Changed Import session on the New workspace screen to create a new workspace ([#11845](https://github.com/getpaseo/paseo/pull/11845))
- Changed closing a New Agent tab with an unsent draft to ask before discarding it ([#11660](https://github.com/getpaseo/paseo/pull/11660))
- Changed Cmd/Ctrl+click on a sidebar workspace to open it instead of entering select mode ([#11472](https://github.com/getpaseo/paseo/pull/11472))
- Changed agents that already reported to their caller with `send_agent_prompt` to skip the extra finished notice ([#11583](https://github.com/getpaseo/paseo/pull/11583))

### Plugins

- Added a workspace layout API so plugins can open, move and close panes and tabs ([#11328](https://github.com/getpaseo/paseo/pull/11328))
- Added `ProviderIcon` so plugins can show Paseo's provider icons ([#4664](https://github.com/getpaseo/paseo/pull/4664) by [@omercnet](https://github.com/omercnet))
- Added `requirements.app` to set a separate minimum app version from the daemon's ([#11494](https://github.com/getpaseo/paseo/pull/11494) by [@mcowger](https://github.com/mcowger))
- Fixed a plugin error in a press handler or timer closing the iOS and Android app ([#11412](https://github.com/getpaseo/paseo/pull/11412))
- Fixed plugin popovers on web and desktop loading their content twice on each open ([#11748](https://github.com/getpaseo/paseo/pull/11748) by [@tomgrin10](https://github.com/tomgrin10))
- Fixed the desktop app keeping every replaced plugin version in memory after plugin reloads ([#11800](https://github.com/getpaseo/paseo/pull/11800))
- Fixed plugin operations deleting plugin entries added to `config.json` by hand ([#11501](https://github.com/getpaseo/paseo/pull/11501) by [@matchy233](https://github.com/matchy233))
- Fixed registry plugin installs failing with Missing npm artifact when npm leaves registry URLs out of lockfiles ([#11656](https://github.com/getpaseo/paseo/pull/11656) by [@Brandon168](https://github.com/Brandon168))
- Fixed local plugin reloads taking 12 to 21 seconds when the daemon runs under a large directory ([#11653](https://github.com/getpaseo/paseo/pull/11653))

### Fixed

- Fixed thinking level, mode and model changes on a running agent snapping back to the old value ([#11850](https://github.com/getpaseo/paseo/pull/11850))
- Fixed finished agents flashing back to running for a moment ([#11764](https://github.com/getpaseo/paseo/pull/11764))
- Fixed Send now on a queued message cancelling the running turn instead of steering it ([#11827](https://github.com/getpaseo/paseo/pull/11827))
- Fixed a failed or finished send replacing a follow-up draft typed while it was sending ([#11448](https://github.com/getpaseo/paseo/pull/11448) by [@suniceman](https://github.com/suniceman))
- Fixed an attached image over 2000 px breaking every later turn in its chat ([#5119](https://github.com/getpaseo/paseo/pull/5119) by [@RUIIIOVO](https://github.com/RUIIIOVO))
- Fixed voice mode agents never speaking back when Paseo tools were off ([#11161](https://github.com/getpaseo/paseo/pull/11161))
- Fixed turning off voice mode without a daemon connection leaving the microphone on ([#11587](https://github.com/getpaseo/paseo/pull/11587) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed the app taking up to a minute to reconnect after returning from the background ([#10348](https://github.com/getpaseo/paseo/pull/10348) by [@dongsun1](https://github.com/dongsun1))
- Fixed one failed WebSocket handshake doubling the reconnect delay ([#11428](https://github.com/getpaseo/paseo/pull/11428) by [@suniceman](https://github.com/suniceman))
- Fixed chats staying on Reconnecting after the app switched to a faster connection ([#11029](https://github.com/getpaseo/paseo/pull/11029) by [@tmhaha](https://github.com/tmhaha))
- Fixed Updating messages staying visible after reopening a cached chat ([#11464](https://github.com/getpaseo/paseo/pull/11464) by [@oyzh888](https://github.com/oyzh888))
- Fixed terminal output stopping after a reconnect reused its subscription ([#10433](https://github.com/getpaseo/paseo/pull/10433) by [@chirag127](https://github.com/chirag127))
- Fixed Files showing Host is not connected when the app launched before the host connected ([#11679](https://github.com/getpaseo/paseo/pull/11679))
- Fixed Created and Last prompt sorting disappearing while a host is offline ([#11728](https://github.com/getpaseo/paseo/pull/11728))
- Fixed sideways swipes on horizontal scroll areas opening or closing the side panels on iOS and Android ([#11841](https://github.com/getpaseo/paseo/pull/11841))
- Fixed iOS header taps scrolling the chat, Explorer or workspace list to the top ([#11262](https://github.com/getpaseo/paseo/pull/11262) by [@yzim](https://github.com/yzim))
- Fixed a file sheet dismissed while opening leaving an invisible backdrop that blocked taps ([#11317](https://github.com/getpaseo/paseo/pull/11317) by [@LiebeLee](https://github.com/LiebeLee))
- Fixed bottom sheets staying open when dismissed before their open animation started ([#11632](https://github.com/getpaseo/paseo/pull/11632))
- Fixed Android attaching nothing when the app was recreated during image selection ([#7734](https://github.com/getpaseo/paseo/pull/7734))
- Fixed middle-clicking a tab on Linux pasting the selection into the terminal ([#11818](https://github.com/getpaseo/paseo/pull/11818))
- Fixed Find dropping the first keys typed right after Cmd/Ctrl+F ([#11812](https://github.com/getpaseo/paseo/pull/11812))
- Fixed pasting a file into the web composer inserting its path instead of attaching it ([#11718](https://github.com/getpaseo/paseo/pull/11718))
- Fixed Content font size not applying to existing user messages in web chat ([#11469](https://github.com/getpaseo/paseo/pull/11469) by [@bearyjd](https://github.com/bearyjd))
- Fixed `<br>` in a Markdown table cell splitting the table row ([#9587](https://github.com/getpaseo/paseo/pull/9587) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed hidden chat rows shifting the reading position on web ([#11538](https://github.com/getpaseo/paseo/pull/11538) by [@kogekiplay](https://github.com/kogekiplay))
- Fixed links to outside folders without a trailing slash opening as a broken file tab ([#11786](https://github.com/getpaseo/paseo/pull/11786))
- Fixed the Scripts menu staying stale after `paseo.json` changes ([#11768](https://github.com/getpaseo/paseo/pull/11768) by [@odoo-mvds](https://github.com/odoo-mvds))
- Fixed the empty tool call details text touching the screen edge ([#9129](https://github.com/getpaseo/paseo/pull/9129) by [@ilteoood](https://github.com/ilteoood))
- Fixed a plugin slash command with an attachment being sent to the agent as a message ([#11483](https://github.com/getpaseo/paseo/pull/11483) by [@suniceman](https://github.com/suniceman))
- Fixed Archive finished subagents skipping closed subagents ([#10865](https://github.com/getpaseo/paseo/pull/10865) by [@sbhas2k](https://github.com/sbhas2k))
- Fixed Import Session missing the newest ACP sessions ([#10675](https://github.com/getpaseo/paseo/pull/10675))
- Fixed Import Session hiding the provider error while Retry runs ([#11654](https://github.com/getpaseo/paseo/pull/11654))
- Fixed Import session failing to open chats from older custom Codex providers ([#11852](https://github.com/getpaseo/paseo/pull/11852))
- Fixed setup dropping project suggestions from providers that answer after 60 seconds ([#11438](https://github.com/getpaseo/paseo/pull/11438) by [@suniceman](https://github.com/suniceman))
- Fixed Open in file manager showing for workspaces on remote hosts ([#11463](https://github.com/getpaseo/paseo/pull/11463) by [@sleroq](https://github.com/sleroq))
- Fixed Reveal in Finder for workspaces rooted at `/` ([#11206](https://github.com/getpaseo/paseo/pull/11206) by [@suniceman](https://github.com/suniceman))
- Fixed large HTML files previewing as a blank pane on desktop ([#11504](https://github.com/getpaseo/paseo/pull/11504))
- Fixed the Paseo RPM failing to install alongside other Electron RPMs ([#11354](https://github.com/getpaseo/paseo/pull/11354))
- Fixed Restart and close terminals leaving terminal programs running on Windows ([#11398](https://github.com/getpaseo/paseo/pull/11398))
- Fixed agent creation hanging behind provider checks for deleted worktrees ([#11646](https://github.com/getpaseo/paseo/pull/11646) by [@ralston](https://github.com/ralston))
- Fixed finished Claude subagents showing as running or canceled after reopening a chat or restarting the daemon ([#10848](https://github.com/getpaseo/paseo/pull/10848), [#11594](https://github.com/getpaseo/paseo/pull/11594), [#11602](https://github.com/getpaseo/paseo/pull/11602) by [@monarchmaisuriya](https://github.com/monarchmaisuriya), [@desmond-rai](https://github.com/desmond-rai))
- Fixed Claude agents started by Paseo missing Claude Code's chat titles ([#11057](https://github.com/getpaseo/paseo/pull/11057) by [@Zayooo00](https://github.com/Zayooo00))
- Fixed turns Claude starts on its own staying hidden in reopened chats until Reload ([#11405](https://github.com/getpaseo/paseo/pull/11405))
- Fixed Claude Code system notices being dropped from the chat ([#11419](https://github.com/getpaseo/paseo/pull/11419) by [@minamorl](https://github.com/minamorl))
- Fixed Claude Code's Goal set reply missing from imported chats ([#11733](https://github.com/getpaseo/paseo/pull/11733))
- Fixed Claude Code Stop hook warnings telling you to press a shortcut that opens Add project in Paseo ([#11792](https://github.com/getpaseo/paseo/pull/11792))
- Fixed listing commands in an archived Claude chat starting Claude Code ([#11521](https://github.com/getpaseo/paseo/pull/11521) by [@RawSalmon69](https://github.com/RawSalmon69))
- Fixed Stop failing on unresponsive Pi and OMP agents ([#11618](https://github.com/getpaseo/paseo/pull/11618) by [@LouisDeconinck](https://github.com/LouisDeconinck))
- Fixed Pi turns never finishing when an extension handles the prompt ([#10572](https://github.com/getpaseo/paseo/pull/10572) by [@jsilhan](https://github.com/jsilhan))
- Fixed Pi prompts timing out during extension preflight and then running anyway ([#11525](https://github.com/getpaseo/paseo/pull/11525) by [@Stelath](https://github.com/Stelath))
- Fixed Pi showing the prompt twice when an extension sends context before the reply ([#11533](https://github.com/getpaseo/paseo/pull/11533) by [@Stelath](https://github.com/Stelath))
- Fixed Pi chats skipping project skills and settings in trusted workspaces ([#11527](https://github.com/getpaseo/paseo/pull/11527) by [@patrick-motard](https://github.com/patrick-motard))
- Fixed new Pi agents failing with an old extension error after the conflict was fixed ([#11642](https://github.com/getpaseo/paseo/pull/11642))
- Fixed Pi receiving a cancellation when an agent approved its prompt with a chosen option ([#11814](https://github.com/getpaseo/paseo/pull/11814) by [@djbclark](https://github.com/djbclark))
- Fixed the OMP Fast toggle missing before the first prompt ([#11553](https://github.com/getpaseo/paseo/pull/11553))
- Fixed finished OMP form questions losing the question and chosen answer ([#11697](https://github.com/getpaseo/paseo/pull/11697), [#11706](https://github.com/getpaseo/paseo/pull/11706) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed a failed Codex startup crashing the daemon ([#11847](https://github.com/getpaseo/paseo/pull/11847) by [@xilinshancun](https://github.com/xilinshancun))
- Fixed idle Codex agents never releasing their resources after Codex exits ([#11839](https://github.com/getpaseo/paseo/pull/11839) by [@michaelmwu](https://github.com/michaelmwu))
- Fixed Codex sends reporting failure after 60 seconds while Codex was still starting ([#11547](https://github.com/getpaseo/paseo/pull/11547) by [@nonononull](https://github.com/nonononull))
- Fixed Codex features staying hidden behind a wrapper command such as `env codex` ([#11221](https://github.com/getpaseo/paseo/pull/11221) by [@suniceman](https://github.com/suniceman))
- Fixed answers to Codex async questions being rejected ([#11225](https://github.com/getpaseo/paseo/pull/11225) by [@suniceman](https://github.com/suniceman))
- Fixed reopening a Codex chat resetting its last-activity time ([#10760](https://github.com/getpaseo/paseo/pull/10760) by [@Juns-g](https://github.com/Juns-g))
- Fixed OpenCode reply paragraphs running together ([#11745](https://github.com/getpaseo/paseo/pull/11745))
- Fixed Antigravity subagent tool calls splitting streamed replies mid-word ([#11535](https://github.com/getpaseo/paseo/pull/11535) by [@Suhail](https://github.com/Suhail))
- Fixed Antigravity turns ending as completed after an internal executor error ([#10885](https://github.com/getpaseo/paseo/pull/10885) by [@vecyang1](https://github.com/vecyang1), [@luoph](https://github.com/luoph))
- Fixed ACP chats failing to reopen when the provider rejects the saved thinking level ([#10333](https://github.com/getpaseo/paseo/pull/10333))
- Fixed the ACP thinking picker keeping the old level after a mode change ([#11478](https://github.com/getpaseo/paseo/pull/11478) by [@suniceman](https://github.com/suniceman))
- Fixed ACP setting errors leaving out the provider's explanation ([#11431](https://github.com/getpaseo/paseo/pull/11431) by [@suniceman](https://github.com/suniceman))
- Fixed Muse usage losing token totals after a context update ([#11389](https://github.com/getpaseo/paseo/pull/11389) by [@suniceman](https://github.com/suniceman))
- Fixed the Claude Usage card staying rate limited for hours ([#11597](https://github.com/getpaseo/paseo/pull/11597))
- Fixed Claude Usage showing the old plan after a subscription change ([#11685](https://github.com/getpaseo/paseo/pull/11685) by [@matchy233](https://github.com/matchy233))
- Fixed Codex Usage showing 0 credits for accounts without a credit balance ([#11515](https://github.com/getpaseo/paseo/pull/11515) by [@vivekkalyan](https://github.com/vivekkalyan))
- Fixed Copilot Usage failing when the premium request quota is exceeded ([#11006](https://github.com/getpaseo/paseo/pull/11006) by [@nathanmcnulty](https://github.com/nathanmcnulty))
- Fixed Copilot Usage reading the token of another host or account from GitHub CLI ([#11689](https://github.com/getpaseo/paseo/pull/11689))
- Fixed Create PR from a fork opening the pull request on the fork instead of its parent ([#11436](https://github.com/getpaseo/paseo/pull/11436) by [@suniceman](https://github.com/suniceman))
- Fixed a fork pull request disappearing from its worktree workspace after the first push ([#11441](https://github.com/getpaseo/paseo/pull/11441) by [@suniceman](https://github.com/suniceman))
- Fixed Create PR returning the API URL instead of the pull request page ([#11439](https://github.com/getpaseo/paseo/pull/11439) by [@suniceman](https://github.com/suniceman))
- Fixed GitHub check details failing to load annotations ([#11476](https://github.com/getpaseo/paseo/pull/11476) by [@suniceman](https://github.com/suniceman))
- Fixed GitHub check details dropping annotations when a job log is unavailable ([#11509](https://github.com/getpaseo/paseo/pull/11509))
- Fixed Gitea and Forgejo draft pull requests showing as open and conflicting ([#11545](https://github.com/getpaseo/paseo/pull/11545) by [@goodideal](https://github.com/goodideal))
- Fixed workspaces with an IPv6 Git remote not detecting their Gitea or Forgejo forge ([#11692](https://github.com/getpaseo/paseo/pull/11692) by [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- Fixed workspace refreshes stalling when a `gh` or `glab` command ignores its timeout ([#11252](https://github.com/getpaseo/paseo/pull/11252), [#11411](https://github.com/getpaseo/paseo/pull/11411))
- Fixed scheduled runs in a Paseo worktree creating a duplicate project ([#10378](https://github.com/getpaseo/paseo/pull/10378) by [@kotusenka](https://github.com/kotusenka))
- Fixed archiving an agent failing with Unknown agent while another archive or close runs ([#10590](https://github.com/getpaseo/paseo/pull/10590) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed an agent's last reply being cut off when a notification arrived mid-reply ([#11578](https://github.com/getpaseo/paseo/pull/11578) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed a queued message running in the mode of a prompt sent after it ([#11722](https://github.com/getpaseo/paseo/pull/11722))
- Fixed `paseo ls --json` dropping timestamps and background work ([#11423](https://github.com/getpaseo/paseo/pull/11423) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed `paseo inspect` and `paseo ls` hiding the model for Cursor Auto ([#11693](https://github.com/getpaseo/paseo/pull/11693))
- Fixed `paseo ls --label` with a malformed label listing every agent ([#11707](https://github.com/getpaseo/paseo/pull/11707) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed `paseo terminal capture` and `paseo terminal send-keys` ignoring `--json` ([#11710](https://github.com/getpaseo/paseo/pull/11710) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed `paseo terminal create --workspace` failing for workspaces past the first ten ([#11799](https://github.com/getpaseo/paseo/pull/11799) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed `paseo schedule update --model` failing unless the provider was repeated ([#11796](https://github.com/getpaseo/paseo/pull/11796) by [@KiritoXDone](https://github.com/KiritoXDone))
- Fixed `paseo workspace ls` reporting a wrong password as a stopped daemon ([#11676](https://github.com/getpaseo/paseo/pull/11676) by [@chirag127](https://github.com/chirag127))
- Fixed `paseo daemon status` leaving out unconfirmed terminal cleanup ([#11658](https://github.com/getpaseo/paseo/pull/11658) by [@chirag127](https://github.com/chirag127))
- Fixed CLI archive, detach and reload scanning all agent history for a full agent ID ([#11617](https://github.com/getpaseo/paseo/pull/11617) by [@maci0](https://github.com/maci0))

## 0.18.2 - 2026-11-30

- **Redesigned model picker:** Pick models from a two-pane desktop view with cross-provider search, an in-place phone drawer with a thinking slider, and per-provider model lists in settings. ([#11186](https://github.com/getpaseo/paseo/pull/11186), [#11280](https://github.com/getpaseo/paseo/pull/11280), [#11295](https://github.com/getpaseo/paseo/pull/11295), [#11371](https://github.com/getpaseo/paseo/pull/11371), [#11313](https://github.com/getpaseo/paseo/pull/11313))
- **File actions and filter:** Filter the Files tree by name, and reveal, open in your default app, download, or copy paths from chat file links, file tabs, and sidebar trees. ([#11073](https://github.com/getpaseo/paseo/pull/11073), [#11299](https://github.com/getpaseo/paseo/pull/11299), [#11320](https://github.com/getpaseo/paseo/pull/11320) by [@YASICJUNWOO](https://github.com/YASICJUNWOO), [@apple-ouyang](https://github.com/apple-ouyang), [@iqshen](https://github.com/iqshen), [@Ctrl-Creeper](https://github.com/Ctrl-Creeper), [@softyoda](https://github.com/softyoda))
- **New butterfly app icons:** Desktop and mobile now share the updated butterfly icon, with proper macOS Dock sizing and system lighting. ([#11091](https://github.com/getpaseo/paseo/pull/11091))
- **Live usage updates:** Claude and Codex usage summaries now update as turns finish instead of waiting for the five-minute poll. ([#11170](https://github.com/getpaseo/paseo/pull/11170) by [@Zayooo00](https://github.com/Zayooo00))
- **Faster CLI startup:** Paseo CLI commands now start 7 to 22 times faster by loading only the requested command. ([#11155](https://github.com/getpaseo/paseo/pull/11155), [#11193](https://github.com/getpaseo/paseo/pull/11193), [#11363](https://github.com/getpaseo/paseo/pull/11363))
- **Native ACP question cards:** Plugin ACP providers such as Antigravity now pause on interactive form questions with Paseo's question card instead of printing numbered lists. ([#11135](https://github.com/getpaseo/paseo/pull/11135) by [@djbclark](https://github.com/djbclark), [@krazyjakee](https://github.com/krazyjakee))
- **OMP background jobs:** OMP agents now list running background tasks above the composer and let you stop them without interrupting the agent. ([#11270](https://github.com/getpaseo/paseo/pull/11270) by [@mcowger](https://github.com/mcowger))
- **Plugin HTTP tunnels:** Plugins can now expose local HTTP services at public HTTPS URLs through tunnel providers, with built-in `cloudflared` and Tailscale Funnel support. ([#11036](https://github.com/getpaseo/paseo/pull/11036))

### Added

- Added `--all` to `paseo schedule ls` to list schedules targeting existing agents, and noted hidden schedules in table output ([#11243](https://github.com/getpaseo/paseo/pull/11243) by [@suniceman](https://github.com/suniceman))
- Added `activeTurnBehavior: "queue"` support for non-agent senders so plugins and UI actions can queue prompts behind a running turn ([#11169](https://github.com/getpaseo/paseo/pull/11169))

### Improved

- Reduced app memory use by dropping duplicate in-memory copies of cached transcripts ([#11322](https://github.com/getpaseo/paseo/pull/11322))
- Held the native launch splash until the restored workspace is on screen so mobile cold starts no longer flash empty frames or spinners ([#11348](https://github.com/getpaseo/paseo/pull/11348))
- Added a neutral focus border to the message composer ([#11097](https://github.com/getpaseo/paseo/pull/11097), [#11272](https://github.com/getpaseo/paseo/pull/11272) by [@Zayooo00](https://github.com/Zayooo00))
- Changed protocol parsing to ignore unknown newer fields and skip unrecognized list items instead of dropping whole messages ([#11284](https://github.com/getpaseo/paseo/pull/11284))
- Improved workspace lookup speed on hosts with many workspaces by filtering before loading workspace configs ([#11266](https://github.com/getpaseo/paseo/pull/11266))

### Changed

- Changed unattended Hub agent runs and their subagents to automatically deny unexpected permission prompts instead of blocking until timeout ([#11179](https://github.com/getpaseo/paseo/pull/11179))
- Changed delegated agent turn-end notices with pending work to appear as compact tool rows instead of peer message bubbles ([#11175](https://github.com/getpaseo/paseo/pull/11175))

### Fixed

- Fixed iOS composer buttons ignoring taps while the software keyboard is open and the model picker opening behind the keyboard on unfolded wide screens ([#11276](https://github.com/getpaseo/paseo/pull/11276))
- Fixed tapping Fullscreen or Exit fullscreen in the mobile composer closing the keyboard and flashing misaligned frames ([#11326](https://github.com/getpaseo/paseo/pull/11326))
- Fixed phone photos and large Android image batches failing to send by uploading images as chunked files and downscaling HEIC photos ([#11137](https://github.com/getpaseo/paseo/pull/11137), [#9328](https://github.com/getpaseo/paseo/pull/9328), [#11281](https://github.com/getpaseo/paseo/pull/11281) by [@Brandon168](https://github.com/Brandon168))
- Fixed Android's system Bold text setting clipping trailing characters and labels across the app ([#11162](https://github.com/getpaseo/paseo/pull/11162) by [@JustinJoshi](https://github.com/JustinJoshi))
- Fixed the discovered Models list in Android provider settings failing to scroll ([#11350](https://github.com/getpaseo/paseo/pull/11350) by [@ilteoood](https://github.com/ilteoood))
- Fixed mobile sending push notifications for the active chat by counting native touches and typing as presence ([#8070](https://github.com/getpaseo/paseo/pull/8070) by [@truelecter](https://github.com/truelecter))
- Fixed SVG files opening as blank image previews on iOS and Android ([#9094](https://github.com/getpaseo/paseo/pull/9094))
- Fixed reconnects on hosts with many workspaces causing mobile freezes and 60-second request timeouts ([#11145](https://github.com/getpaseo/paseo/pull/11145) by [@TheUnlimited64](https://github.com/TheUnlimited64))
- Fixed desktop browser tabs controlled by an agent stealing keyboard focus from chat composers ([#11158](https://github.com/getpaseo/paseo/pull/11158) by [@puchkoff](https://github.com/puchkoff))
- Fixed the web and desktop image lightbox staying stuck on screen after switching to another session ([#11358](https://github.com/getpaseo/paseo/pull/11358) by [@matchy233](https://github.com/matchy233))
- Fixed long desktop and web chats crashing with React error #185 during scroll re-measurement ([#11138](https://github.com/getpaseo/paseo/pull/11138) by [@kogekiplay](https://github.com/kogekiplay))
- Fixed scrolling older history crashing desktop when a timeline plugin reuses output IDs across messages ([#8498](https://github.com/getpaseo/paseo/pull/8498) by [@kevinle128](https://github.com/kevinle128), [@ykurilov](https://github.com/ykurilov))
- Fixed opening Changes with wrapped long lines freezing the desktop app ([#11113](https://github.com/getpaseo/paseo/pull/11113))
- Fixed streaming code blocks growing and shrinking by a line while their closing fence arrives ([#7006](https://github.com/getpaseo/paseo/pull/7006) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed sending a steering message while an agent streams splitting the reply in half ([#5267](https://github.com/getpaseo/paseo/pull/5267))
- Fixed the Schedules screen staying on a spinner when another saved host is offline or still connecting ([#11361](https://github.com/getpaseo/paseo/pull/11361) by [@agenore](https://github.com/agenore))
- Fixed starting a new session on another host submitting an unavailable remembered model instead of selecting an available one ([#9052](https://github.com/getpaseo/paseo/pull/9052) by [@mcowger](https://github.com/mcowger))
- Fixed the composer showing the wrong thinking level when an agent's level is absent from its model's option list ([#10937](https://github.com/getpaseo/paseo/pull/10937) by [@ortschun](https://github.com/ortschun))
- Fixed unexpanded Windows environment-variable paths like `%TEMP%\file.md` rendering as broken links in chat ([#11228](https://github.com/getpaseo/paseo/pull/11228) by [@suniceman](https://github.com/suniceman))
- Fixed Open in Antigravity on macOS launching the `agy` CLI instead of Antigravity IDE ([#10893](https://github.com/getpaseo/paseo/pull/10893) by [@wangfh5](https://github.com/wangfh5))
- Fixed opening a built-in plugin's settings page showing a "not installed or listed" error ([#11308](https://github.com/getpaseo/paseo/pull/11308))
- Fixed local host images inside plugin Markdown surfaces failing to render inline ([#11171](https://github.com/getpaseo/paseo/pull/11171))
- Fixed agent metadata disappearing from plugin views after an app reload ([#11265](https://github.com/getpaseo/paseo/pull/11265))
- Fixed Android terminal input doubling characters, dropping Backspace, breaking Korean/Pinyin/Gboard suggestions, and mishandling hardware Enter ([#11146](https://github.com/getpaseo/paseo/pull/11146), [#11318](https://github.com/getpaseo/paseo/pull/11318) by [@apple-ouyang](https://github.com/apple-ouyang), [@lennartschoch](https://github.com/lennartschoch), [@jasonmarkperez](https://github.com/jasonmarkperez))
- Fixed Light-mode terminals reporting dark colors to terminal apps and added live light/dark theme change notifications ([#11163](https://github.com/getpaseo/paseo/pull/11163), [#11312](https://github.com/getpaseo/paseo/pull/11312) by [@gstamp](https://github.com/gstamp))
- Fixed web and desktop terminals using the interface font instead of the configured Code font on the DOM renderer ([#11099](https://github.com/getpaseo/paseo/pull/11099) by [@sh0nuff](https://github.com/sh0nuff))
- Fixed Windows terminals exiting immediately on busy machines when ConPTY startup takes more than five seconds ([#11238](https://github.com/getpaseo/paseo/pull/11238))
- Fixed closing terminals or stopping the daemon on Windows leaving terminal programs running ([#11147](https://github.com/getpaseo/paseo/pull/11147))
- Fixed Cursor usage showing HTTP 401 or missing cards across macOS Keychain, encrypted desktop stores, and Windows ([#11148](https://github.com/getpaseo/paseo/pull/11148) by [@jasonhnd](https://github.com/jasonhnd), [@KronixDev](https://github.com/KronixDev), [@kiawin](https://github.com/kiawin), [@ChicorSun](https://github.com/ChicorSun), [@kbitz](https://github.com/kbitz))
- Fixed OpenCode v2 agents hiding plan usage windows in the chat meter and Codex usage reading stale OpenCode v1 logins ([#11153](https://github.com/getpaseo/paseo/pull/11153) by [@Wu-Jiayang](https://github.com/Wu-Jiayang))
- Fixed Usage missing custom Claude and Codex providers configured with separate credential directories ([#11149](https://github.com/getpaseo/paseo/pull/11149) by [@QichangZheng](https://github.com/QichangZheng))
- Fixed Claude and Codex wrapper commands or environment tokens showing a mismatched local account in Usage ([#11154](https://github.com/getpaseo/paseo/pull/11154))
- Fixed Claude progress updates hiding inside collapsed Thinking rows and multi-block messages repeating their final block ([#11160](https://github.com/getpaseo/paseo/pull/11160) by [@ThePharmer](https://github.com/ThePharmer))
- Fixed orphaned Claude CLI child processes leaking on concurrent resume or early cancel, and bounded headless metadata generation ([#11143](https://github.com/getpaseo/paseo/pull/11143) by [@desmond-rai](https://github.com/desmond-rai), [@nickmaglowsch](https://github.com/nickmaglowsch))
- Fixed idle Claude agents being marked as failed when their process exits cleanly with code 0 ([#11273](https://github.com/getpaseo/paseo/pull/11273) by [@lucamzanon](https://github.com/lucamzanon))
- Fixed Claude Advisor tool calls staying unsettled when rebuilding chat history ([#11202](https://github.com/getpaseo/paseo/pull/11202) by [@LucasValeQueiroz](https://github.com/LucasValeQueiroz), [@SirisZheng](https://github.com/SirisZheng))
- Fixed updated plugin system prompt instructions not reaching resumed Claude sessions ([#10917](https://github.com/getpaseo/paseo/pull/10917) by [@Tomblarom](https://github.com/Tomblarom))
- Fixed Codex alias `-c mcp_servers.*` overrides disappearing when Paseo injects MCP servers ([#11142](https://github.com/getpaseo/paseo/pull/11142))
- Fixed OpenCode v2 models having no Default thinking option to return to base model behavior ([#11184](https://github.com/getpaseo/paseo/pull/11184) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed Pi and OMP live streaming splitting thinking and answer blocks out of order ([#11159](https://github.com/getpaseo/paseo/pull/11159))
- Fixed Pi chat history opening empty when transcripts contain unlinked title or model-change metadata ([#11379](https://github.com/getpaseo/paseo/pull/11379))
- Fixed sending a Pi extension slash command mid-turn aborting the active response ([#11341](https://github.com/getpaseo/paseo/pull/11341) by [@tridao](https://github.com/tridao))
- Fixed a rejected Pi history or rewind extension prompt crashing the daemon worker ([#11329](https://github.com/getpaseo/paseo/pull/11329) by [@thomasvan](https://github.com/thomasvan))
- Fixed completed Pi Tintinweb background subagents staying marked as Running ([#11168](https://github.com/getpaseo/paseo/pull/11168) by [@amcfague](https://github.com/amcfague))
- Fixed background OMP catalog refreshes triggering cancelled startup model requests ([#11129](https://github.com/getpaseo/paseo/pull/11129) by [@mcowger](https://github.com/mcowger))
- Fixed OMP turns timing out after ten minutes while actively streaming or waiting on a question card ([#11079](https://github.com/getpaseo/paseo/pull/11079) by [@LiebeLee](https://github.com/LiebeLee))
- Fixed Antigravity deferred turns ending early after an interim reply when the final background tool completes ([#10924](https://github.com/getpaseo/paseo/pull/10924) by [@Juns-g](https://github.com/Juns-g))
- Fixed stopping an unresponsive ACP agent leaving later prompts stuck behind an active foreground turn ([#11152](https://github.com/getpaseo/paseo/pull/11152))
- Fixed resumed Muse sessions dropping daemon and plugin system instructions ([#10915](https://github.com/getpaseo/paseo/pull/10915) by [@Tomblarom](https://github.com/Tomblarom))
- Fixed Unix-socket, named-pipe, non-loopback, and HTTP-proxy daemons dropping injected Paseo MCP tools and terminal activity reporting ([#11144](https://github.com/getpaseo/paseo/pull/11144))
- Fixed repeated daemon restarts duplicating provider image attachments in temporary directories ([#7895](https://github.com/getpaseo/paseo/pull/7895) by [@cleiter](https://github.com/cleiter))
- Fixed concurrent reloads of the same agent failing with "Unknown agent" ([#8369](https://github.com/getpaseo/paseo/pull/8369) by [@tieo](https://github.com/tieo))
- Fixed `paseo agent logs --tail` timing out on very large chat histories ([#10723](https://github.com/getpaseo/paseo/pull/10723) by [@minamorl](https://github.com/minamorl))
- Fixed `paseo agent logs` hanging instead of exiting after a daemon request timeout ([#11360](https://github.com/getpaseo/paseo/pull/11360))
- Fixed `paseo permit ls` missing pending permissions from background agents and agents past the first 200 ([#10655](https://github.com/getpaseo/paseo/pull/10655) by [@NightMachinery](https://github.com/NightMachinery))
- Fixed `paseo --host host:port` giving generic credential advice on HTTP 400 instead of suggesting `wss://` for TLS endpoints ([#11383](https://github.com/getpaseo/paseo/pull/11383))

### Plugins

- Added `update_workspace` and workspace `metadata` support to Paseo MCP and `PluginWorkspaceSnapshot` ([#11166](https://github.com/getpaseo/paseo/pull/11166))
- Fixed server plugin compilation failing when a dependency's type declarations import Node ambient types ([#8618](https://github.com/getpaseo/paseo/pull/8618) by [@nkwib](https://github.com/nkwib))

## 0.18.1 - 2026-11-27

- **Host metadata instructions:** Set host-wide instructions once to guide language, tone, and formatting for generated workspace titles, branch names, commit messages, and pull requests. ([#11064](https://github.com/getpaseo/paseo/pull/11064))
- **Enterprise spending usage:** Usage now shows Claude extra-usage spending and Codex individual spending limits with reset times. ([#8976](https://github.com/getpaseo/paseo/pull/8976) by [@mcowger](https://github.com/mcowger), [@JasprW](https://github.com/JasprW))

### Fixed

- Fixed Android agent push notifications arriving minutes late during Doze ([#8501](https://github.com/getpaseo/paseo/pull/8501) by [@truelecter](https://github.com/truelecter))
- Fixed Command Center results reordering mid-word while typing ([#11085](https://github.com/getpaseo/paseo/pull/11085))
- Fixed composer slash and `@` autocomplete stopping after closing a web overlay or opening while a prompt submits ([#11041](https://github.com/getpaseo/paseo/pull/11041))
- Fixed the Starting ref popover in New Workspace jumping in height and shifting rows on first open ([#11042](https://github.com/getpaseo/paseo/pull/11042))
- Fixed the iOS Home Screen web app status bar overlapping focus-mode tabs, the overlay sidebar, and the Mermaid fullscreen viewer on wide layouts ([#9970](https://github.com/getpaseo/paseo/pull/9970) by [@mywaffles](https://github.com/mywaffles))
- Fixed Mark as read on a workspace not clearing finished terminal attention ([#11040](https://github.com/getpaseo/paseo/pull/11040))
- Fixed GitLab merge request checks and pipeline details failing with 404 when the pipeline runs in a fork project ([#11074](https://github.com/getpaseo/paseo/pull/11074))
- Fixed messages sent while Pi runs a turn it started itself failing instead of queuing ([#11077](https://github.com/getpaseo/paseo/pull/11077))
- Fixed OpenCode v2 tool approvals staying stuck after OpenCode already dropped the request ([#11061](https://github.com/getpaseo/paseo/pull/11061) by [@rhettjay](https://github.com/rhettjay))
- Fixed idle cleanup keeping OpenCode v2 chats in memory while another session runs on the shared server ([#11039](https://github.com/getpaseo/paseo/pull/11039))
- Fixed idle ACP agents failing permanently after their process exits instead of reopening on the next message ([#11047](https://github.com/getpaseo/paseo/pull/11047))
- Fixed Kimi usage failing or showing an expired login for global `kimi.ai` accounts ([#8505](https://github.com/getpaseo/paseo/pull/8505) by [@benthecarman](https://github.com/benthecarman))
- Fixed the Z.ai Usage card missing when GLM Agent is signed in via `Z_AI_API_KEY` or its credentials file ([#8376](https://github.com/getpaseo/paseo/pull/8376) by [@Peanut-HZM](https://github.com/Peanut-HZM))

### Plugins

- Added OMP tool-call intent to `item.metadata.intent` for timeline plugins ([#10727](https://github.com/getpaseo/paseo/pull/10727) by [@mcowger](https://github.com/mcowger))

## 0.18.0 - 2026-11-27

- **Remote workspace browser proxy:** Desktop browser tabs in remote workspaces now route through the workspace daemon, so remote `localhost` servers open directly in Paseo. ([#10944](https://github.com/getpaseo/paseo/pull/10944) by [@airon-assustadus](https://github.com/airon-assustadus))
- **Per-device notification preferences:** Each device can choose which agent, terminal, and plugin events send notifications, and plugins can send notifications and handle taps. ([#10888](https://github.com/getpaseo/paseo/pull/10888))
- **Agent profile system prompts:** Save an optional system prompt on an agent profile to apply it to new agents started from that profile. ([#10996](https://github.com/getpaseo/paseo/pull/10996))
- **More syntax highlighting:** Syntax highlighting now covers diff and patch files along with Ruby, Kotlin, TOML, SQL, Lua, Protobuf, PowerShell, Groovy, Gradle, Scala, CMake, Properties, INI, R, Perl, and LaTeX. ([#11026](https://github.com/getpaseo/paseo/pull/11026) by [@hmalaspina](https://github.com/hmalaspina), [@kukicola](https://github.com/kukicola), [@MaximeConan](https://github.com/MaximeConan), [@singleton11](https://github.com/singleton11), [@chandlerok](https://github.com/chandlerok))

### Changed

- Changed ACP providers to cache model catalogs across daemon restarts instead of probing in the background, and cleaned up Antigravity ACP flags and metadata. Requires [Antigravity CLI 1.5.1 or later](https://paseo.sh/docs/supported-providers/antigravity) ([#10992](https://github.com/getpaseo/paseo/pull/10992))

### Fixed

- Fixed Paseo iOS crashing shortly after connecting when an enabled client plugin imports `react-native` ([#11011](https://github.com/getpaseo/paseo/pull/11011))
- Fixed OpenCode v2 agents staying stuck in running after Stop when stream events were missed or chat history was large ([#10955](https://github.com/getpaseo/paseo/pull/10955))
- Fixed steering a Pi agent during a run it started on its own aborting the run instead of steering it ([#10977](https://github.com/getpaseo/paseo/pull/10977) by [@viiqswim](https://github.com/viiqswim))
- Fixed creating a workspace from a pull request in a fork clone checking out the fork's pull request with the same number ([#10987](https://github.com/getpaseo/paseo/pull/10987))
- Fixed dropping images or files onto the composer leaving the input unfocused ([#11022](https://github.com/getpaseo/paseo/pull/11022))

## 0.17.6 - 2026-11-27

### Improved

- Reorganized Settings into Device and Host sections and consolidated sparse pages ([#10933](https://github.com/getpaseo/paseo/pull/10933))
- Added arrow-key navigation for models, providers, and profiles in the model picker ([#10929](https://github.com/getpaseo/paseo/pull/10929), [#10962](https://github.com/getpaseo/paseo/pull/10962))
- Added an in-place Refresh control for Tailscale availability in host settings and setup ([#10903](https://github.com/getpaseo/paseo/pull/10903))

### Changed

- Removed the Antigravity usage source that ran `agy -p /usage` in the background ([#10953](https://github.com/getpaseo/paseo/pull/10953) by [@luoph](https://github.com/luoph))

### Fixed

- Fixed Paseo Android crashing on Samsung devices when a chat shows a code block or quote ([#10964](https://github.com/getpaseo/paseo/pull/10964))
- Fixed mouse clicks not selecting model picker rows on Android ([#10972](https://github.com/getpaseo/paseo/pull/10972))
- Fixed macOS Desktop freezing during startup because of Dock progress bar updates ([#10939](https://github.com/getpaseo/paseo/pull/10939))
- Fixed Linux AppImage leaking its runtime environment into shells and child processes ([#10920](https://github.com/getpaseo/paseo/pull/10920))
- Fixed background Git fetches on Linux spawning orphan D-Bus daemons and retrying failing auth in a loop ([#10921](https://github.com/getpaseo/paseo/pull/10921))
- Fixed flashes when restoring archived workspaces and agents, and added an unarchiving state ([#10928](https://github.com/getpaseo/paseo/pull/10928))
- Fixed worktree ownership drifting outside the configured worktrees root ([#10878](https://github.com/getpaseo/paseo/pull/10878))
- Fixed new web tabs losing projects after another tab evicts the directory cache ([#10942](https://github.com/getpaseo/paseo/pull/10942))
- Fixed timelines dropping rows when a rewind epoch changes ([#8794](https://github.com/getpaseo/paseo/pull/8794) by [@LiebeLee](https://github.com/LiebeLee))

## 0.17.5 - 2026-11-26

- **Archive workspaces together:** Cmd/Ctrl+click a workspace in the sidebar to select multiple workspaces and archive them in one step. ([#10798](https://github.com/getpaseo/paseo/pull/10798), [#10821](https://github.com/getpaseo/paseo/pull/10821))
- **Copy quoted drafts:** Copy a quote from a reply with one tap, without the `>` markers. ([#10608](https://github.com/getpaseo/paseo/pull/10608) by [@pedrovieira](https://github.com/pedrovieira), [@dinhphieu](https://github.com/dinhphieu))
- **Redesigned agent profiles page:** Agent profiles have their own dedicated settings page, and the model picker saves a new profile in one tap. ([#10789](https://github.com/getpaseo/paseo/pull/10789), [#10824](https://github.com/getpaseo/paseo/pull/10824))
- **Redesigned Add project:** Add project opens on folder search, with Clone and New folder one tab away. ([#10767](https://github.com/getpaseo/paseo/pull/10767))
- **Choose how Desktop updates:** Desktop can download updates automatically, only notify you, or never check. ([#10785](https://github.com/getpaseo/paseo/pull/10785))
- **First-class Tailscale support:** Turn on Tailscale for a host from its settings or from setup, without editing its configuration. ([#10801](https://github.com/getpaseo/paseo/pull/10801))

### Added

- Added host icons, connection types, and latency to the host picker ([#10702](https://github.com/getpaseo/paseo/pull/10702) by [@artile](https://github.com/artile))
- Added agent profiles to model picker search and the Command Center ([#10774](https://github.com/getpaseo/paseo/pull/10774))
- Added Archive on finish to `paseo schedule create`, `paseo schedule update`, and the schedule MCP tools ([#8479](https://github.com/getpaseo/paseo/pull/8479) by [@ArnoldHueteG](https://github.com/ArnoldHueteG))
- Added newer Factory Droid models by updating its catalog entry to Droid 1.20.0 ([#10779](https://github.com/getpaseo/paseo/pull/10779) by [@dsingal0](https://github.com/dsingal0))

### Changed

- Changed automatic stable Desktop updates to check at most every 6 hours and to wait 24 hours after each update ([#10882](https://github.com/getpaseo/paseo/pull/10882), [#10901](https://github.com/getpaseo/paseo/pull/10901))

### Fixed

- Fixed agents hiding the subagents they create from tabs and the subagent track ([#10887](https://github.com/getpaseo/paseo/pull/10887))
- Fixed parent agents getting a Claude subagent's interim reply instead of its final reply when the subagent waits on background work ([#10864](https://github.com/getpaseo/paseo/pull/10864))
- Fixed agents that watch a pull request staying in Running after their turn ends ([#10740](https://github.com/getpaseo/paseo/pull/10740) by [@drgould](https://github.com/drgould))
- Fixed the Changes pane offering no Push or Pull when the remote is not named `origin` ([#10679](https://github.com/getpaseo/paseo/pull/10679))
- Fixed a pane switching to the wrong tab after you split or move its active tab out ([#10716](https://github.com/getpaseo/paseo/pull/10716))
- Fixed New workspace leaving focus on the project button after you choose a project ([#10632](https://github.com/getpaseo/paseo/pull/10632))
- Fixed archived chats staying in memory until the window reloads ([#10866](https://github.com/getpaseo/paseo/pull/10866))
- Fixed hover cards and other overlays slowing down in long app sessions ([#10778](https://github.com/getpaseo/paseo/pull/10778) by [@maci0](https://github.com/maci0))
- Fixed Desktop freezing when you open a chat whose last turn has hundreds of tool calls ([#8661](https://github.com/getpaseo/paseo/pull/8661) by [@luoph](https://github.com/luoph))
- Fixed direct connections dropping on slow links while a large timeline loads ([#10651](https://github.com/getpaseo/paseo/pull/10651) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed large Git workspaces stalling the daemon while their file watchers scan ([#10788](https://github.com/getpaseo/paseo/pull/10788), [#10602](https://github.com/getpaseo/paseo/pull/10602))
- Fixed a Git change in one repository rescanning every checkout ([#10863](https://github.com/getpaseo/paseo/pull/10863) by [@viiqswim](https://github.com/viiqswim))
- Fixed iOS chats staying blank when a pending question is taller than the screen ([#10759](https://github.com/getpaseo/paseo/pull/10759))
- Fixed Android long-press text selection in chat leaving the magnifier stuck on screen ([#10844](https://github.com/getpaseo/paseo/pull/10844))
- Fixed mobile sheet footers dropping behind the system bar when the keyboard closes ([#10827](https://github.com/getpaseo/paseo/pull/10827))
- Fixed the sidebar toggle covering plugin screen titles on macOS ([#10773](https://github.com/getpaseo/paseo/pull/10773))
- Fixed Windows file links with a slash before the drive letter failing to open ([#7711](https://github.com/getpaseo/paseo/pull/7711))
- Fixed Import Session giving up on slow providers and hiding provider errors ([#10516](https://github.com/getpaseo/paseo/pull/10516) by [@chirag127](https://github.com/chirag127), [@derek-geekdive](https://github.com/derek-geekdive))
- Fixed OMP 19.1 `ask` questions not showing a question card ([#10862](https://github.com/getpaseo/paseo/pull/10862) by [@gtoxlili](https://github.com/gtoxlili))
- Fixed OpenCode 2 agents with their own MCP servers failing when a shared OpenCode server is running. Requires OpenCode 2.0.29 or later ([#10752](https://github.com/getpaseo/paseo/pull/10752))
- Fixed deleted OpenCode subagents staying in the subagent track ([#8332](https://github.com/getpaseo/paseo/pull/8332))
- Fixed stopped Claude background subagents showing as running after you reopen the parent ([#9013](https://github.com/getpaseo/paseo/pull/9013))
- Fixed plugin and Paseo instructions replacing a Codex agent's own `developer_instructions` ([#10792](https://github.com/getpaseo/paseo/pull/10792))
- Fixed the OpenCode Go usage card missing when the Go key is in OpenCode's `auth.json` ([#10678](https://github.com/getpaseo/paseo/pull/10678))
- Fixed GitHub, GitLab, and Gitea commands on Windows breaking multiline arguments and expanding `%VAR%` text ([#10685](https://github.com/getpaseo/paseo/pull/10685))
- Fixed `paseo hub login` printing a link without the code ([#10751](https://github.com/getpaseo/paseo/pull/10751))
- Fixed Hub trigger runs failing on Antigravity and other plugin providers without tool policy support ([#10889](https://github.com/getpaseo/paseo/pull/10889))
- Fixed Hub sessions being refused when they read a daemon's provider controls ([#10794](https://github.com/getpaseo/paseo/pull/10794))
- Fixed Hermes and other plugin ACP providers leaving processes running after a model list refresh times out ([#10867](https://github.com/getpaseo/paseo/pull/10867))
- Fixed a plugin's agent tools returning `Tool not found` after the plugin reloads during a turn ([#10106](https://github.com/getpaseo/paseo/pull/10106) by [@tomgrin10](https://github.com/tomgrin10))
- Fixed replies changed by a timeline plugin losing Copy, Fork, and turn duration ([#10795](https://github.com/getpaseo/paseo/pull/10795) by [@Brandon168](https://github.com/Brandon168))
- Fixed idle plugin sessions waking the daemon every 10 seconds ([#9363](https://github.com/getpaseo/paseo/pull/9363) by [@Brandon168](https://github.com/Brandon168))

### Security

- Changed Claude Code 2.1.326 or later to receive MCP server tokens over stdin instead of in process arguments that other local users can read ([#10698](https://github.com/getpaseo/paseo/pull/10698) by [@mdbraber](https://github.com/mdbraber))
- Fixed repository teardown commands running on archive for pull request worktrees whose setup you have not approved ([#10694](https://github.com/getpaseo/paseo/pull/10694))

### Plugins

- Added launch wraps so plugins can run agents, terminals, and worktree commands inside a sandbox ([#10786](https://github.com/getpaseo/paseo/pull/10786) by [@clkao](https://github.com/clkao), [@bendavid](https://github.com/bendavid))
- Added the parent workspace to plugin workspace snapshots ([#10781](https://github.com/getpaseo/paseo/pull/10781) by [@spatenotte](https://github.com/spatenotte))
- Updated the bundled `paseo-plugin` skill to the current plugin API ([#10793](https://github.com/getpaseo/paseo/pull/10793))

## 0.17.4 - 2026-11-23

### Fixed

- Fixed numbered sublists overlapping their text and quotes inside lists overlapping later messages on Android ([#10499](https://github.com/getpaseo/paseo/pull/10499))
- Fixed Android terminal input so it asks the keyboard to exclude typed text from personalized learning ([#10586](https://github.com/getpaseo/paseo/pull/10586))
- Fixed conversations disappearing when directory capitalization differs on a case-insensitive file system ([#10555](https://github.com/getpaseo/paseo/pull/10555) by [@yzim](https://github.com/yzim))
- Fixed interrupt and steer messages to archived agents being queued without starting a turn ([#10611](https://github.com/getpaseo/paseo/pull/10611) by [@thomasvan](https://github.com/thomasvan))
- Fixed Hermes Shell rows omitting part of the command ([#10614](https://github.com/getpaseo/paseo/pull/10614))
- Fixed OpenCode Go usage for logins stored in the OpenCode 2 database, including Console sign-ins and API keys ([#8729](https://github.com/getpaseo/paseo/pull/8729), [#10612](https://github.com/getpaseo/paseo/pull/10612))
- Fixed existing OpenCode sessions failing to reopen after Paseo tool definitions change ([#10533](https://github.com/getpaseo/paseo/pull/10533) by [@Peanut-HZM](https://github.com/Peanut-HZM))
- Fixed Paseo tools missing from agents that use MCP protocol version `2026-07-28` ([#10558](https://github.com/getpaseo/paseo/pull/10558) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed Codex MCP startup failures missing from daemon warning logs ([#10566](https://github.com/getpaseo/paseo/pull/10566))
- Fixed the daemon exiting when it closes a session after the plugin process has stopped ([#10585](https://github.com/getpaseo/paseo/pull/10585))
- Fixed Git commands selecting the wrong repository when a directory has the layout of a bare repository ([#10587](https://github.com/getpaseo/paseo/pull/10587))
- Fixed Claude Auto permission mode being unavailable on Bedrock and Vertex ([#6904](https://github.com/getpaseo/paseo/pull/6904))
- Fixed the sidebar host settings button requiring two clicks to open settings ([#10562](https://github.com/getpaseo/paseo/pull/10562) by [@ShalokShalom](https://github.com/ShalokShalom))
- Fixed the Changes pane not offering Push for a new branch that was never pushed in a regular checkout ([#10631](https://github.com/getpaseo/paseo/pull/10631))
- Fixed the daemon using the wrong model catalog when Hub sends a workspace directory for trigger validation ([#10582](https://github.com/getpaseo/paseo/pull/10582))

## 0.17.3 - 2026-11-22

### Fixed

- Fixed iPhone sheets such as Workspace tabs ignoring body swipes to expand, scroll, or collapse ([#10525](https://github.com/getpaseo/paseo/pull/10525))
- Fixed Antigravity applying the default model's thinking levels to every model, which blocked Orchestrator chats from opening ([#10524](https://github.com/getpaseo/paseo/pull/10524))
- Fixed `/` and `@` pickers disappearing until reload after returning to a workspace through window history ([#8954](https://github.com/getpaseo/paseo/pull/8954) by [@viking1201](https://github.com/viking1201))

## 0.17.2 - 2026-11-22

- **Turn and session stats:** View per-turn and session timing, token, cache, and cost metrics for Claude, OpenCode v2, Pi, Oh My Pi, and plugin providers. ([#10496](https://github.com/getpaseo/paseo/pull/10496), [#10510](https://github.com/getpaseo/paseo/pull/10510))
- **Automatic model list refresh:** Enabled providers refresh their model lists in the background every 30 minutes. ([#10481](https://github.com/getpaseo/paseo/pull/10481))
- **Sidebar usage by default:** The sidebar usage summary is enabled by default, sources for inactive providers start hidden, and source toggles move to a Sources list. ([#10491](https://github.com/getpaseo/paseo/pull/10491))
- **Agents can steer turns:** Agents can steer another agent's running turn alongside queueing or interrupting it, and receive delivery guidance in the response. ([#10483](https://github.com/getpaseo/paseo/pull/10483))

### Added

- Added Archive workspace to the mobile workspace actions menu ([#10507](https://github.com/getpaseo/paseo/pull/10507))
- Added provider docs links, fuller diagnostic reports, and a scrollable Models list with inline refresh to provider settings ([#10487](https://github.com/getpaseo/paseo/pull/10487))

### Changed

- Removed the "This chat uses OpenCode v2." info row from OpenCode v2 chats ([#10490](https://github.com/getpaseo/paseo/pull/10490))

### Fixed

- Fixed pressing Tab or Enter in the slash menu running a stale `/exit` choice and archiving the agent ([#10484](https://github.com/getpaseo/paseo/pull/10484) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed busy host connections dropping to reconnect when multiple connections are saved ([#10395](https://github.com/getpaseo/paseo/pull/10395))
- Fixed retrying an edited New workspace form hitting a conflict error after a failed start, and unified composer error alerts ([#10482](https://github.com/getpaseo/paseo/pull/10482))
- Fixed Antigravity turns staying running after creating a recurring schedule ([#10469](https://github.com/getpaseo/paseo/pull/10469))
- Fixed daemon startup and plugin reloads leaving zombie child processes for local directory plugins ([#10470](https://github.com/getpaseo/paseo/pull/10470))

## 0.17.1 - 2026-11-21

- **Antigravity approvals and history:** Choose a permission mode, answer tool approvals, and import or reopen sessions. Requires [Antigravity CLI 1.5.0 or later](https://paseo.sh/docs/supported-providers/antigravity). ([#10193](https://github.com/getpaseo/paseo/pull/10193))
- **Use existing worktrees:** Start a workspace in a worktree you already have, or create one from a branch or pull request. ([#10190](https://github.com/getpaseo/paseo/pull/10190))
- **Update providers in Paseo:** See each provider's status and installed version, and update supported CLIs from the app. ([#9568](https://github.com/getpaseo/paseo/pull/9568), [#9661](https://github.com/getpaseo/paseo/pull/9661))
- **Provider quota forecasts:** Usage shows when your current pace will use up a quota before it resets. ([#10289](https://github.com/getpaseo/paseo/pull/10289), [#10385](https://github.com/getpaseo/paseo/pull/10385))
- **Watch PRs and MRs:** Ask an agent to watch a pull or merge request for new checks, reviews, and comments. ([#10148](https://github.com/getpaseo/paseo/pull/10148), [#10279](https://github.com/getpaseo/paseo/pull/10279), [#10280](https://github.com/getpaseo/paseo/pull/10280))
- **Heartbeats in Background work:** See and stop an agent's heartbeats next to its background tasks. ([#10097](https://github.com/getpaseo/paseo/pull/10097), [#10216](https://github.com/getpaseo/paseo/pull/10216))
- **Agent messages wait their turn:** By default, messages from other agents wait for the current turn to end. ([#9757](https://github.com/getpaseo/paseo/pull/9757), [#10404](https://github.com/getpaseo/paseo/pull/10404))
- **More goose models:** Select models from every provider configured in goose. ([#9719](https://github.com/getpaseo/paseo/pull/9719) by [@i386](https://github.com/i386))
- **Plugin agent instructions:** Plugins can add their own instructions to agents. ([#9781](https://github.com/getpaseo/paseo/pull/9781))

### Added

- Added OpenRouter credit balances and API key spending to Usage and `paseo usage` ([#10269](https://github.com/getpaseo/paseo/pull/10269))
- Added Antigravity account quotas to Usage ([#10232](https://github.com/getpaseo/paseo/pull/10232) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Added Antigravity skills to `/` suggestions ([#10383](https://github.com/getpaseo/paseo/pull/10383))
- Added bundled orchestration skills to Antigravity ([#10273](https://github.com/getpaseo/paseo/pull/10273))
- Added shortcuts to open the model picker and cycle thinking levels with Cmd/Ctrl+/ and Cmd/Ctrl+Shift+/ ([#10147](https://github.com/getpaseo/paseo/pull/10147))
- Added agent settings to Command Center search before the first message ([#10182](https://github.com/getpaseo/paseo/pull/10182) by [@cleiter](https://github.com/cleiter))
- Added Rewind to Command Center for the latest turn ([#10144](https://github.com/getpaseo/paseo/pull/10144))
- Added a separate Ultracode toggle for Claude ([#10150](https://github.com/getpaseo/paseo/pull/10150) by [@fivetaku](https://github.com/fivetaku))
- Added Flex speed for Codex ([#9809](https://github.com/getpaseo/paseo/pull/9809) by [@qjqqyy](https://github.com/qjqqyy))
- Added syntax highlighting for shell scripts and Dockerfiles ([#10178](https://github.com/getpaseo/paseo/pull/10178))
- Added project listing on connected daemons for Hub sessions ([#10392](https://github.com/getpaseo/paseo/pull/10392))
- Added labels and workspace IDs to `paseo ls --json` ([#10076](https://github.com/getpaseo/paseo/pull/10076))

### Changed

- Changed content width to Default, Wide, and Full presets that also resize open chats and Markdown previews ([#10231](https://github.com/getpaseo/paseo/pull/10231))
- Changed Antigravity tool cards to show shell commands, output, and file diffs ([#10379](https://github.com/getpaseo/paseo/pull/10379))
- Changed Clone from GitHub to show matching private repositories first ([#10264](https://github.com/getpaseo/paseo/pull/10264))
- Changed healthy quota bars in Usage to green ([#10397](https://github.com/getpaseo/paseo/pull/10397))
- Changed worktree teardown to keep the worktree when the command times out ([#9852](https://github.com/getpaseo/paseo/pull/9852) by [@ragokan](https://github.com/ragokan))
- Changed workspace navigation on mobile to acknowledge taps sooner ([#9887](https://github.com/getpaseo/paseo/pull/9887))
- Changed workspace Git status to skip its reload after a short reconnect with no file changes ([#10142](https://github.com/getpaseo/paseo/pull/10142) by [@VladimirGVP](https://github.com/VladimirGVP))
- Changed `browser_new_tab` to ask agents to choose a Desktop when several are connected ([#10189](https://github.com/getpaseo/paseo/pull/10189))

### Fixed

- Fixed an online host's workspaces going missing ([#10318](https://github.com/getpaseo/paseo/pull/10318))
- Fixed chat history timing out when many open chats refresh after reconnecting ([#10368](https://github.com/getpaseo/paseo/pull/10368))
- Fixed slow reopening of long Claude chats while the daemon is busy ([#10369](https://github.com/getpaseo/paseo/pull/10369))
- Fixed images from a live reply waiting for images in another chat's history to load ([#10371](https://github.com/getpaseo/paseo/pull/10371))
- Fixed agents failing to recover after stopping a foreground daemon with Ctrl+C ([#10381](https://github.com/getpaseo/paseo/pull/10381))
- Fixed long Antigravity chats losing the end of their history after a daemon restart ([#10428](https://github.com/getpaseo/paseo/pull/10428))
- Fixed Antigravity turns ending while a background command is still running ([#10310](https://github.com/getpaseo/paseo/pull/10310))
- Fixed the Add model sheet staying open after saving a custom model ([#10432](https://github.com/getpaseo/paseo/pull/10432))
- Fixed slash suggestions failing when a provider reports duplicate command names ([#10275](https://github.com/getpaseo/paseo/pull/10275))
- Fixed resumed Codex sessions using their previous working directory for configuration and MCP servers ([#10390](https://github.com/getpaseo/paseo/pull/10390) by [@tabulius-ux](https://github.com/tabulius-ux))
- Fixed stale Codex subagent statuses after reopening or rewinding the parent chat ([#10171](https://github.com/getpaseo/paseo/pull/10171) by [@AnalyticETH](https://github.com/AnalyticETH))
- Fixed Usage showing the previous Claude account's quota after switching accounts ([#10236](https://github.com/getpaseo/paseo/pull/10236))
- Fixed the sidebar usage row dropping period labels when several usage windows are pinned ([#10274](https://github.com/getpaseo/paseo/pull/10274))
- Fixed Changes failing to recognize a checkout immediately after restoring its worktree ([#10224](https://github.com/getpaseo/paseo/pull/10224), [#10304](https://github.com/getpaseo/paseo/pull/10304), [#10406](https://github.com/getpaseo/paseo/pull/10406))
- Fixed split-pane dividers stopping or lagging during drags ([#5996](https://github.com/getpaseo/paseo/pull/5996))
- Fixed double-click word selection and triple-click line selection in diffs ([#10252](https://github.com/getpaseo/paseo/pull/10252) by [@pedrovieira](https://github.com/pedrovieira))
- Fixed the composer and chat column losing alignment when Chat outline is enabled ([#10277](https://github.com/getpaseo/paseo/pull/10277))
- Fixed the web composer's focus shortcut hint overlapping the placeholder ([#6200](https://github.com/getpaseo/paseo/pull/6200))
- Fixed the archive shortcut failing when the active workspace's sidebar group is collapsed ([#10356](https://github.com/getpaseo/paseo/pull/10356) by [@hiennd-ctrl](https://github.com/hiennd-ctrl), [@neihyud](https://github.com/neihyud))
- Fixed other sessions and plugins seeing a workspace as active while another session is archiving it ([#10391](https://github.com/getpaseo/paseo/pull/10391) by [@tabulius-ux](https://github.com/tabulius-ux))
- Fixed Android composer buttons requiring a second tap after typing or zooming a chat image ([#10057](https://github.com/getpaseo/paseo/pull/10057), [#10308](https://github.com/getpaseo/paseo/pull/10308))
- Fixed swiping a terminal in an Android browser opening the keyboard ([#10225](https://github.com/getpaseo/paseo/pull/10225) by [@tonylt](https://github.com/tonylt))
- Fixed Collapse turns hiding a finished OMP or Pi reply when an idle provider notice appears ([#10135](https://github.com/getpaseo/paseo/pull/10135))
- Fixed repeated finish notifications while an agent responds to background tasks ([#10200](https://github.com/getpaseo/paseo/pull/10200))
- Fixed an empty chat losing the prompt and start of a reply after reconnecting mid-reply ([#9723](https://github.com/getpaseo/paseo/pull/9723) by [@ragokan](https://github.com/ragokan))
- Fixed changing the Claude thinking level stopping its background work ([#10008](https://github.com/getpaseo/paseo/pull/10008) by [@gilad-rubin](https://github.com/gilad-rubin))
- Fixed OpenCode turns staying running after a shared OpenCode service stops ([#10187](https://github.com/getpaseo/paseo/pull/10187))
- Fixed OMP denying an approved tool call when session or grant choices were offered ([#10126](https://github.com/getpaseo/paseo/pull/10126) by [@dsingal0](https://github.com/dsingal0))
- Fixed a Codex message stopped before its turn starts showing an error instead of canceled ([#9931](https://github.com/getpaseo/paseo/pull/9931) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed Changes failing to open when Git metadata watching reaches its limit ([#10188](https://github.com/getpaseo/paseo/pull/10188))
- Fixed copying selected reply text into plain-text targets with unwanted Markdown syntax ([#10079](https://github.com/getpaseo/paseo/pull/10079) by [@danberindei](https://github.com/danberindei))
- Fixed Markdown previews and source views losing their scroll position when switching between them ([#10195](https://github.com/getpaseo/paseo/pull/10195) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed file tabs in split panes showing or focusing the wrong file ([#9888](https://github.com/getpaseo/paseo/pull/9888) by [@KosmoCHE](https://github.com/KosmoCHE))
- Fixed touch-screen submenus closing as soon as they open ([#10175](https://github.com/getpaseo/paseo/pull/10175) by [@christiantwu](https://github.com/christiantwu))
- Fixed dictation failing after another chat that used the microphone closes ([#10185](https://github.com/getpaseo/paseo/pull/10185) by [@Brandon168](https://github.com/Brandon168))
- Fixed clipped text on Samsung DeX ([#9995](https://github.com/getpaseo/paseo/pull/9995) by [@easyhunjune](https://github.com/easyhunjune))
- Fixed workspace images in chat failing to load after a slow host connection ([#10111](https://github.com/getpaseo/paseo/pull/10111) by [@ragokan](https://github.com/ragokan))
- Fixed desktop browser screenshots returning fully transparent images ([#9807](https://github.com/getpaseo/paseo/pull/9807) by [@monarchmaisuriya](https://github.com/monarchmaisuriya))
- Fixed Mermaid flowcharts with `@` in labels showing source instead of the diagram ([#10165](https://github.com/getpaseo/paseo/pull/10165) by [@monarchmaisuriya](https://github.com/monarchmaisuriya))
- Fixed hidden background workspaces triggering the dock badge and favicon ([#9983](https://github.com/getpaseo/paseo/pull/9983))
- Fixed desktop sidebar navigation crowding out workspaces ([#9903](https://github.com/getpaseo/paseo/pull/9903) by [@pentatonic-alex](https://github.com/pentatonic-alex))
- Fixed closed PR badges appearing on a repository's default branch ([#10053](https://github.com/getpaseo/paseo/pull/10053))
- Fixed plugin agents failing to reopen after their provider closes the session ([#10153](https://github.com/getpaseo/paseo/pull/10153))
- Fixed plugin screens and settings failing to use plugin state hooks ([#10049](https://github.com/getpaseo/paseo/pull/10049))

### Plugins

- Added plugin control of worktree creation, removal, and restoration ([#10278](https://github.com/getpaseo/paseo/pull/10278))
- Added a `focusHost` navigation option that selects the destination host in the sidebar ([#5574](https://github.com/getpaseo/paseo/pull/5574) by [@discwl](https://github.com/discwl))

## 0.16.2 - 2026-11-18

### Fixed

- Fixed Collapse turns hiding a finished reply when Claude answers a later background task notification ([#10092](https://github.com/getpaseo/paseo/pull/10092))
- Fixed detached worktree commits getting lost when archiving a workspace ([#10009](https://github.com/getpaseo/paseo/pull/10009) by [@ragokan](https://github.com/ragokan))
- Fixed Desktop updates leaving an older daemon running when an earlier Desktop session started it ([#10067](https://github.com/getpaseo/paseo/pull/10067))
- Fixed daemons losing their Hub connection after execution permissions changed ([#10113](https://github.com/getpaseo/paseo/pull/10113))
- Fixed saved hosts disappearing when one stored entry could not be read ([#9847](https://github.com/getpaseo/paseo/pull/9847) by [@ragokan](https://github.com/ragokan))
- Fixed worktree creation timing out while scanning large ignored folders that `.worktreeinclude` does not name ([#10020](https://github.com/getpaseo/paseo/pull/10020) by [@mgranderath](https://github.com/mgranderath))
- Fixed Steer cancelling a Claude compaction in progress ([#10028](https://github.com/getpaseo/paseo/pull/10028) by [@NightMachinery](https://github.com/NightMachinery))
- Fixed agents getting stuck after a second Stop when the provider reused the cancelled turn ID ([#9774](https://github.com/getpaseo/paseo/pull/9774) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed Desktop staying blank after its renderer exited unexpectedly ([#10035](https://github.com/getpaseo/paseo/pull/10035))
- Fixed failed file downloads taking over the app window on web and Desktop ([#9937](https://github.com/getpaseo/paseo/pull/9937) by [@panta82](https://github.com/panta82))
- Fixed Import Session losing its scroll position when you select Load more ([#9974](https://github.com/getpaseo/paseo/pull/9974))
- Fixed terminals failing to open when the home filesystem refuses Unix sockets, such as on AFS ([#9214](https://github.com/getpaseo/paseo/pull/9214) by [@bendavid](https://github.com/bendavid))
- Fixed timed-out Git watchers repeatedly rescanning large repositories ([#9828](https://github.com/getpaseo/paseo/pull/9828) by [@Spshulem](https://github.com/Spshulem))
- Fixed `paseo workspace create --path .` using the local daemon's directory instead of the caller's ([#10010](https://github.com/getpaseo/paseo/pull/10010))
- Fixed MCP agent status and list responses omitting background work for idle agents ([#10022](https://github.com/getpaseo/paseo/pull/10022) by [@ortschun](https://github.com/ortschun))
- Fixed the thinking selector showing an old level after OMP changes it ([#9841](https://github.com/getpaseo/paseo/pull/9841) by [@dsingal0](https://github.com/dsingal0))

## 0.16.1 - 2026-11-17

### Fixed

- Fixed Claude Bypass approving actions without a permission card when a `permissions.ask` rule or a hook that returns `ask` required one ([#9927](https://github.com/getpaseo/paseo/pull/9927))
- Fixed controls being touch-sized on a touch-screen laptop when a trackpad or mouse is its primary input ([#9909](https://github.com/getpaseo/paseo/pull/9909) by [@michaelhthomas](https://github.com/michaelhthomas))
- Fixed Claude sessions failing until `/login` when Paseo refreshed the Claude model list while Claude Code was renewing an expired access token ([#9855](https://github.com/getpaseo/paseo/pull/9855) by [@daysun-k](https://github.com/daysun-k))
- Fixed Add host text fields on web drawing without a box, which left the host password field invisible ([#9865](https://github.com/getpaseo/paseo/pull/9865) by [@angusb93](https://github.com/angusb93))
- Fixed an OpenCode question that could not be answered or dismissed after a new message steered the turn ([#9891](https://github.com/getpaseo/paseo/pull/9891))
- Fixed Pi and OMP model names that contain `/` being cut to the text after the last slash ([#9823](https://github.com/getpaseo/paseo/pull/9823), [#9836](https://github.com/getpaseo/paseo/pull/9836) by [@rms523](https://github.com/rms523))
- Fixed Changes leaving out an edit when the file was saved with the same size in the same second it was staged ([#9854](https://github.com/getpaseo/paseo/pull/9854))
- Fixed an error toast that never closed when marking a chat as read failed ([#9837](https://github.com/getpaseo/paseo/pull/9837))
- Fixed wait results and finish notifications after a daemon restart joining an agent's self-started reply to the reply before it ([#9846](https://github.com/getpaseo/paseo/pull/9846))
- Fixed Codex chats staying loaded in the daemon until restart when a client opened them only to read their history ([#9859](https://github.com/getpaseo/paseo/pull/9859) by [@Spshulem](https://github.com/Spshulem))

## 0.16.0 - 2026-11-16

- **Background tasks:** See and stop background tasks above the composer for Claude Code, Codex and OpenCode v2. ([#6220](https://github.com/getpaseo/paseo/pull/6220), [#9162](https://github.com/getpaseo/paseo/pull/9162), [#9635](https://github.com/getpaseo/paseo/pull/9635) by [@fxlelouarn](https://github.com/fxlelouarn))
- **Built-in plugin gallery:** Browse, search and install plugins without leaving Paseo. Manage their settings and updates from the same page. ([#9752](https://github.com/getpaseo/paseo/pull/9752))
- **Command center tabs:** Switch between Workspaces, Files and Actions, with recent workspaces shown first. Search now includes archived workspaces and matches agent titles within their workspace. ([#9689](https://github.com/getpaseo/paseo/pull/9689))
- **Plugin sidebar views:** Plugins can replace the sidebar with their own workspace and agent layout across connected hosts. Choose a view per device in Settings → Sidebar. ([#8906](https://github.com/getpaseo/paseo/pull/8906))
- **Plugin composer controls:** Plugins can add composer controls, edit drafts and attachments, and change agent settings. They can also add New workspace items and save metadata on agents and workspaces. ([#8744](https://github.com/getpaseo/paseo/pull/8744), [#9209](https://github.com/getpaseo/paseo/pull/9209), [#9207](https://github.com/getpaseo/paseo/pull/9207), [#9734](https://github.com/getpaseo/paseo/pull/9734) by [@michaelmwu](https://github.com/michaelmwu))
- **Arrange Usage cards:** Drag provider cards into your preferred order and turn off cards you do not want in the sidebar summary. Choose the host from Usage settings. ([#9660](https://github.com/getpaseo/paseo/pull/9660), [#9740](https://github.com/getpaseo/paseo/pull/9740), [#9748](https://github.com/getpaseo/paseo/pull/9748), [#9780](https://github.com/getpaseo/paseo/pull/9780))
- **fx provider:** Run [fx](https://paseo.sh/docs/supported-providers/fx), the coding agent from Vercel Labs, in Paseo. Add it from the provider catalog in Settings → Hosts → Providers. ([#9160](https://github.com/getpaseo/paseo/pull/9160))
- **Quieter app reopening:** Returning to an unchanged chat no longer flashes “Updating messages.” Paseo keeps healthy connections open and recovers dropped connections when you return. After reconnecting, an up-to-date chat no longer shows an extra update toast. ([#9242](https://github.com/getpaseo/paseo/pull/9242), [#8651](https://github.com/getpaseo/paseo/pull/8651), [#9086](https://github.com/getpaseo/paseo/pull/9086), [#8855](https://github.com/getpaseo/paseo/pull/8855), [#9116](https://github.com/getpaseo/paseo/pull/9116), [#9558](https://github.com/getpaseo/paseo/pull/9558) by [@adamcstephens](https://github.com/adamcstephens))
- **Rebuilt mobile chat:** Expanding turn summaries, todo cards and tool groups keeps your reading position on iOS and Android. Sending during a scroll moves to the new prompt. ([#8717](https://github.com/getpaseo/paseo/pull/8717), [#9085](https://github.com/getpaseo/paseo/pull/9085), [#9806](https://github.com/getpaseo/paseo/pull/9806), [#9693](https://github.com/getpaseo/paseo/pull/9693))
- **Faster diff loading:** Changes shows the file tree before file contents finish loading. Large diffs load in batches and take priority over background worktree scans. ([#8907](https://github.com/getpaseo/paseo/pull/8907), [#9241](https://github.com/getpaseo/paseo/pull/9241), [#9243](https://github.com/getpaseo/paseo/pull/9243), [#9584](https://github.com/getpaseo/paseo/pull/9584))
- **Faster composer menus:** Command and file suggestions open sooner in large lists and stay against the composer as it changes size. ([#9657](https://github.com/getpaseo/paseo/pull/9657), [#9647](https://github.com/getpaseo/paseo/pull/9647), [#9642](https://github.com/getpaseo/paseo/pull/9642))
- **Keyboard shortcuts on mobile:** A connected keyboard gives iPad and Android the same shortcuts as desktop, including custom bindings. Shift+Tab in the iPad composer switches mode without typing a tab. ([#8625](https://github.com/getpaseo/paseo/pull/8625), [#9561](https://github.com/getpaseo/paseo/pull/9561) by [@jeroenfrenken](https://github.com/jeroenfrenken), [@lstroud](https://github.com/lstroud))
- **Touch-sized tablet controls:** Wide layouts on touch devices have larger buttons and rows. The composer folds controls into the model menu when space runs out. ([#8748](https://github.com/getpaseo/paseo/pull/8748), [#8885](https://github.com/getpaseo/paseo/pull/8885), [#8891](https://github.com/getpaseo/paseo/pull/8891), [#8909](https://github.com/getpaseo/paseo/pull/8909), [#9151](https://github.com/getpaseo/paseo/pull/9151), [#9238](https://github.com/getpaseo/paseo/pull/9238), [#8739](https://github.com/getpaseo/paseo/pull/8739) by [@zeyugao](https://github.com/zeyugao))
- **Undo workspace archive:** Restore an archived workspace with Undo or Cmd/Ctrl+Z during the six-second toast. Paseo checks for unsaved files and unpushed commits before removing a worktree. ([#8904](https://github.com/getpaseo/paseo/pull/8904), [#9104](https://github.com/getpaseo/paseo/pull/9104), [#9625](https://github.com/getpaseo/paseo/pull/9625), [#9753](https://github.com/getpaseo/paseo/pull/9753) by [@ragokan](https://github.com/ragokan))

### Added

- Added a Change base picker for worktree diffs, commits and Git actions ([#8642](https://github.com/getpaseo/paseo/pull/8642), [#8934](https://github.com/getpaseo/paseo/pull/8934) by [@Myasuka](https://github.com/Myasuka))
- Added issue and pull request links that resolve SSH aliases and fork parent repositories ([#8636](https://github.com/getpaseo/paseo/pull/8636), [#9576](https://github.com/getpaseo/paseo/pull/9576))
- Added an iPhone Duo layout with the sidebar and workspace on opposite sides of the fold ([#8741](https://github.com/getpaseo/paseo/pull/8741), [#8901](https://github.com/getpaseo/paseo/pull/8901) by [@zeyugao](https://github.com/zeyugao))
- Added background agents that stay out of tabs, notifications and default agent lists ([#8683](https://github.com/getpaseo/paseo/pull/8683))
- Added syntax highlighting for Terraform and HCL files (`.tf`, `.tfvars`, `.hcl`) ([#9106](https://github.com/getpaseo/paseo/pull/9106))
- Added `PASEO_WORKSPACE_ID` to each agent's environment so an agent can identify, rename or archive its own workspace ([#8939](https://github.com/getpaseo/paseo/pull/8939) by [@DTTerastar](https://github.com/DTTerastar))
- Added plugin badges to sidebar workspace rows ([#7645](https://github.com/getpaseo/paseo/pull/7645) by [@jtomaszewski](https://github.com/jtomaszewski))
- Added a Download button for files without a preview ([#9640](https://github.com/getpaseo/paseo/pull/9640))
- Added Copilot premium-request usage and remaining quota to Usage ([#8489](https://github.com/getpaseo/paseo/pull/8489) by [@thisisryanswift](https://github.com/thisisryanswift))

### Changed

- Changed opening a workspace to restore the tab you left instead of jumping to the agent that needs attention ([#8935](https://github.com/getpaseo/paseo/pull/8935))
- Changed question cards to wait for Next or Submit after you select an option ([#8525](https://github.com/getpaseo/paseo/pull/8525))
- Changed the slash command menu to stop selecting `/exit` by default ([#8905](https://github.com/getpaseo/paseo/pull/8905))
- Changed workspace header controls to fit narrow split panes ([#8740](https://github.com/getpaseo/paseo/pull/8740), [#9088](https://github.com/getpaseo/paseo/pull/9088) by [@zeyugao](https://github.com/zeyugao))
- Changed sending a message to a Pi agent whose process has exited to fail immediately with an instruction to reload the agent ([#8718](https://github.com/getpaseo/paseo/pull/8718))
- Changed Rename workspace in the sidebar on desktop and wide web layouts to edit the title in place instead of opening a dialog ([#9280](https://github.com/getpaseo/paseo/pull/9280))
- Changed What's new to show highlights first, with the full list behind Show all changes ([#9281](https://github.com/getpaseo/paseo/pull/9281))
- Changed Claude Bypass to approve execution requests from ask rules and hooks while keeping questions and plan review interactive ([#9760](https://github.com/getpaseo/paseo/pull/9760))
- Changed Claude permission cards to show the reason supplied by the provider ([#3950](https://github.com/getpaseo/paseo/pull/3950) by [@codebutler](https://github.com/codebutler))
- Changed the pull request pane so Activity can be resized or collapsed to give checks more space ([#9656](https://github.com/getpaseo/paseo/pull/9656))
- Changed macOS desktop tab shortcuts to Cmd+Shift+[ and Cmd+Shift+] ([#7692](https://github.com/getpaseo/paseo/pull/7692) by [@jtomaszewski](https://github.com/jtomaszewski))
- Changed Cmd/Ctrl+N on New workspace to open the project chooser without leaving the draft ([#9741](https://github.com/getpaseo/paseo/pull/9741))
- Changed mobile Settings navigation to restore the sidebar where you left it ([#9641](https://github.com/getpaseo/paseo/pull/9641))

### Fixed

- Fixed long tool details hiding their collapse header or preventing scrolling through their output ([#9770](https://github.com/getpaseo/paseo/pull/9770))
- Fixed image previews briefly showing an error or a stretched image while loading ([#9698](https://github.com/getpaseo/paseo/pull/9698))
- Fixed web and desktop chats jumping to the beginning when older history became virtualized ([#9664](https://github.com/getpaseo/paseo/pull/9664) by [@luoph](https://github.com/luoph))
- Fixed older chat history requiring another mouse-wheel movement after reaching the top ([#9570](https://github.com/getpaseo/paseo/pull/9570))
- Fixed losing code indentation and line breaks when copying a selection across part of a code block ([#9515](https://github.com/getpaseo/paseo/pull/9515) by [@michaelmwu](https://github.com/michaelmwu))
- Fixed overlapping axis titles and clipped labels in Mermaid XY charts ([#9483](https://github.com/getpaseo/paseo/pull/9483) by [@FluidXin](https://github.com/FluidXin))
- Fixed the iOS command menu staying open after tapping a command ([#9755](https://github.com/getpaseo/paseo/pull/9755))
- Fixed retrying an edited agent draft after a failed start ([#9534](https://github.com/getpaseo/paseo/pull/9534) by [@michaelmwu](https://github.com/michaelmwu))
- Fixed model profile buttons ignoring taps on Android tablets ([#9526](https://github.com/getpaseo/paseo/pull/9526) by [@moevis](https://github.com/moevis))
- Fixed Settings losing scroll position and edits after appearance changes ([#9605](https://github.com/getpaseo/paseo/pull/9605))
- Fixed unreadable selected rows in light plugin themes and barely visible highlights in Pure Black ([#9579](https://github.com/getpaseo/paseo/pull/9579) by [@nathansgreen](https://github.com/nathansgreen))
- Fixed missing keyboard focus rings on header and toolbar icon buttons on web and desktop ([#9745](https://github.com/getpaseo/paseo/pull/9745) by [@junjzhang](https://github.com/junjzhang))
- Fixed sidebar rows flashing in the wrong position after a drag on iOS and Android ([#9681](https://github.com/getpaseo/paseo/pull/9681))
- Fixed desktop startup reporting failure while its daemon was still starting ([#9043](https://github.com/getpaseo/paseo/pull/9043) by [@magiclaw](https://github.com/magiclaw))
- Fixed typed characters being lost while web and desktop terminals restored their screen ([#9533](https://github.com/getpaseo/paseo/pull/9533))
- Fixed physical arrow keys failing in Android terminals and dropping the next typed character ([#9407](https://github.com/getpaseo/paseo/pull/9407) by [@moevis](https://github.com/moevis))
- Fixed non-Git workspaces missing Archive workspace in the command center ([#9777](https://github.com/getpaseo/paseo/pull/9777) by [@andheiberg](https://github.com/andheiberg))
- Fixed workspace scripts disappearing when a later configuration read timed out ([#9477](https://github.com/getpaseo/paseo/pull/9477) by [@dinhphieu](https://github.com/dinhphieu))
- Fixed sidebar Usage hiding an account after its usage refresh failed ([#9594](https://github.com/getpaseo/paseo/pull/9594))
- Fixed closed agents staying unread when their provider session no longer existed ([#9737](https://github.com/getpaseo/paseo/pull/9737) by [@luoph](https://github.com/luoph))
- Fixed completion notifications showing an older reply after an autonomous agent turn ([#9793](https://github.com/getpaseo/paseo/pull/9793))
- Fixed interrupting messages failing with "already has an active run" ([#9537](https://github.com/getpaseo/paseo/pull/9537) by [@michaelmwu](https://github.com/michaelmwu))
- Fixed message retries being refused after a failure before delivery to the provider ([#9580](https://github.com/getpaseo/paseo/pull/9580) by [@tmad4000](https://github.com/tmad4000))
- Fixed newly reopened agents losing their provider process on the next idle-cleanup sweep ([#8857](https://github.com/getpaseo/paseo/pull/8857) by [@fdkevin0](https://github.com/fdkevin0))
- Fixed Claude session crons and /loop wakeups being lost to idle runtime cleanup ([#9744](https://github.com/getpaseo/paseo/pull/9744) by [@KronixDev](https://github.com/KronixDev))
- Fixed forking from a reply when a tool started before it and finished afterward ([#9627](https://github.com/getpaseo/paseo/pull/9627) by [@ragokan](https://github.com/ragokan))
- Fixed large Codex history pages stopping history loading when their individual items still fit ([#9432](https://github.com/getpaseo/paseo/pull/9432) by [@RockStone](https://github.com/RockStone))
- Fixed OpenCode sessions failing to reconnect after a daemon restart when OpenCode used Bun ([#9653](https://github.com/getpaseo/paseo/pull/9653) by [@quickwind](https://github.com/quickwind))
- Fixed provider refresh retaining OpenCode v1 after an upgrade to v2 ([#9593](https://github.com/getpaseo/paseo/pull/9593) by [@tkfka1](https://github.com/tkfka1))
- Fixed OpenCode v2 failing to discover plugin tools available only to its session ([#9426](https://github.com/getpaseo/paseo/pull/9426) by [@dptsolutions](https://github.com/dptsolutions))
- Fixed ACP models sharing the wrong thinking levels when the provider supplied levels per model ([#9717](https://github.com/getpaseo/paseo/pull/9717) by [@AlfredRR](https://github.com/AlfredRR), [@doskoi](https://github.com/doskoi))
- Fixed failed ACP tools without output preventing conversation history from loading ([#9467](https://github.com/getpaseo/paseo/pull/9467) by [@Myasuka](https://github.com/Myasuka))
- Fixed Pi and OMP tool calls with null optional arguments appearing as unknown tools ([#9506](https://github.com/getpaseo/paseo/pull/9506) by [@papag00se](https://github.com/papag00se))
- Fixed imported OMP sessions saving a file path instead of their session ID ([#8854](https://github.com/getpaseo/paseo/pull/8854) by [@LiebeLee](https://github.com/LiebeLee))
- Fixed cross-host child agents losing their caller's mode when both used the same provider ([#9512](https://github.com/getpaseo/paseo/pull/9512) by [@ortschun](https://github.com/ortschun))
- Fixed plugin child agents changing from failed or canceled to completed when their session closed ([#8563](https://github.com/getpaseo/paseo/pull/8563) by [@hadan8977](https://github.com/hadan8977))
- Fixed CLI commands acting on a different agent whose title matched a missing full agent ID ([#9680](https://github.com/getpaseo/paseo/pull/9680), [#9731](https://github.com/getpaseo/paseo/pull/9731) by [@ese111](https://github.com/ese111))
- Fixed archive, detach and reload failing for agents omitted from the CLI listing ([#9726](https://github.com/getpaseo/paseo/pull/9726) by [@xunWhale](https://github.com/xunWhale))
- Fixed `paseo agent wait` exiting successfully when no agent matched the ID ([#9782](https://github.com/getpaseo/paseo/pull/9782) by [@Eapp1e](https://github.com/Eapp1e))
- Fixed voice mode failing to start when speech input and output both used OpenAI ([#9779](https://github.com/getpaseo/paseo/pull/9779) by [@Huyvux12](https://github.com/Huyvux12))
- Fixed dictation hiding a stream error behind a 30-second delivery timeout ([#9784](https://github.com/getpaseo/paseo/pull/9784) by [@tieo](https://github.com/tieo))
- Fixed plugin providers rejecting Review attachments in All mode ([#9590](https://github.com/getpaseo/paseo/pull/9590) by [@ese111](https://github.com/ese111))
- Fixed plugin timeline writes accepting kinds that the app could not show ([#7677](https://github.com/getpaseo/paseo/pull/7677) by [@ragokan](https://github.com/ragokan))
- Fixed the chat moving when a turn ended ([#8944](https://github.com/getpaseo/paseo/pull/8944), [#9175](https://github.com/getpaseo/paseo/pull/9175))
- Fixed Claude and OpenCode tool rows changing their title and icon as arguments arrived ([#9248](https://github.com/getpaseo/paseo/pull/9248))
- Fixed the context window popover opening before usage was loaded ([#9212](https://github.com/getpaseo/paseo/pull/9212))
- Fixed sidebar hover cards opening together ([#9071](https://github.com/getpaseo/paseo/pull/9071))

- Fixed the working indicator disappearing when returning to a chat whose agent finished while you were away ([#9170](https://github.com/getpaseo/paseo/pull/9170))
- Fixed Collapse turns hiding an earlier reply inside a later turn's summary line after an idle Claude, Codex or OpenCode agent was resumed ([#9098](https://github.com/getpaseo/paseo/pull/9098))
- Fixed Markdown tables showing as literal pipes when written directly below a paragraph with no blank line ([#8485](https://github.com/getpaseo/paseo/pull/8485) by [@ragokan](https://github.com/ragokan), [@suk-6](https://github.com/suk-6), [@thsrite](https://github.com/thsrite))
- Fixed linked badge images that share a line with text rendering as full-width blocks on web and desktop ([#8530](https://github.com/getpaseo/paseo/pull/8530))
- Fixed View diagram opening fullscreen instead of returning to the inline Mermaid diagram after View source ([#8932](https://github.com/getpaseo/paseo/pull/8932) by [@luoph](https://github.com/luoph))
- Fixed mouse-wheel scrolling running in the opposite direction in chats on Android ([#8693](https://github.com/getpaseo/paseo/pull/8693) by [@sjeon87](https://github.com/sjeon87))
- Fixed unsent composer text and attachments being deleted when an agent tab was closed ([#9079](https://github.com/getpaseo/paseo/pull/9079))
- Fixed pasting text with hyperlinks into the composer dropping the link URLs; links now paste as Markdown ([#8972](https://github.com/getpaseo/paseo/pull/8972))
- Fixed the composer losing focus after clicking Send with a mouse ([#9015](https://github.com/getpaseo/paseo/pull/9015))
- Fixed Add host sending you to Settings from the sidebar and New workspace ([#8512](https://github.com/getpaseo/paseo/pull/8512))
- Fixed a failed agent's red dot and Failed grouping staying in the sidebar after opening the agent or choosing Mark as read ([#8831](https://github.com/getpaseo/paseo/pull/8831))
- Fixed unarchiving a workspace not restoring the agents that were archived with it ([#9210](https://github.com/getpaseo/paseo/pull/9210))
- Fixed the context window popover closing by itself whenever the chat scrolled during a streaming reply ([#8742](https://github.com/getpaseo/paseo/pull/8742) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed the sidebar usage summary updating only when Usage was opened ([#7806](https://github.com/getpaseo/paseo/pull/7806) by [@ragokan](https://github.com/ragokan))
- Fixed History showing "Could not load history" after reloading the web app on the History screen ([#9029](https://github.com/getpaseo/paseo/pull/9029))
- Fixed section links in an HTML file preview replacing the preview with the Paseo app instead of scrolling within the file ([#8559](https://github.com/getpaseo/paseo/pull/8559) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed Files Refresh leaving a newly created file hidden when its folder was collapsed during the refresh ([#8582](https://github.com/getpaseo/paseo/pull/8582) by [@hadan8977](https://github.com/hadan8977))
- Fixed the branch switcher showing "No branches found" while branches are still loading or after the request fails ([#8938](https://github.com/getpaseo/paseo/pull/8938))
- Fixed commit history showing a doubled slash, no rename status and no diff for a file moved up a directory ([#8509](https://github.com/getpaseo/paseo/pull/8509) by [@hadan8977](https://github.com/hadan8977))
- Fixed abandoned connections staying open for up to 45 seconds after the web or desktop app reconnected ([#9067](https://github.com/getpaseo/paseo/pull/9067))
- Fixed a connection routed through another host closing with "The receiving client cannot keep up with host output" while fetching a very large timeline ([#9109](https://github.com/getpaseo/paseo/pull/9109))
- Fixed a connected host staying in error after it was updated to a supported version ([#8423](https://github.com/getpaseo/paseo/pull/8423) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed handshake retries and a once-per-second `relay_e2ee_channel_error` warning continuing after a connection attempt to an unreachable host had timed out ([#9025](https://github.com/getpaseo/paseo/pull/9025), [#9038](https://github.com/getpaseo/paseo/pull/9038))
- Fixed app diagnostics reporting `Last online: never` for a host that had connected and then disconnected ([#9054](https://github.com/getpaseo/paseo/pull/9054), [#9058](https://github.com/getpaseo/paseo/pull/9058))
- Fixed shell commands started by a Codex turn continuing to run after the turn is stopped or interrupted ([#7525](https://github.com/getpaseo/paseo/pull/7525) by [@thomasvan](https://github.com/thomasvan))
- Fixed Claude turns that stop on an API error, such as a session limit or an invalid API key, being reported as completed instead of failed ([#8480](https://github.com/getpaseo/paseo/pull/8480) by [@RRD-dev](https://github.com/RRD-dev), [@luoph](https://github.com/luoph))
- Fixed Claude processes staying in memory until the daemon restarted when an idle chat was reopened without sending a prompt ([#9019](https://github.com/getpaseo/paseo/pull/9019) by [@Brandon168](https://github.com/Brandon168))
- Fixed Claude agents not resuming after a graceful daemon stop or restart when agent recovery is turned on ([#8686](https://github.com/getpaseo/paseo/pull/8686) by [@babo-jeonguk](https://github.com/babo-jeonguk))
- Fixed the effort control missing in the composer for Claude models that come from Claude's `settings.json` ([#8699](https://github.com/getpaseo/paseo/pull/8699) by [@ragokan](https://github.com/ragokan), [@yahao123](https://github.com/yahao123))
- Fixed importing a Claude session failing with `Invalid string length` when its transcript is very large ([#8457](https://github.com/getpaseo/paseo/pull/8457) by [@qwist1233-cpu](https://github.com/qwist1233-cpu))
- Fixed Claude turns that end at the maximum-turn limit losing their final token counts and cost ([#8519](https://github.com/getpaseo/paseo/pull/8519))
- Fixed Codex "Apply file changes" approvals showing no file name or diff before you accept ([#8585](https://github.com/getpaseo/paseo/pull/8585) by [@ragokan](https://github.com/ragokan))
- Fixed the timeline showing only the first file's diff when Codex edits several files in one patch ([#8613](https://github.com/getpaseo/paseo/pull/8613) by [@ragokan](https://github.com/ragokan))
- Fixed Codex session discovery and startup intermittently failing with a SQLite initialization error when several Codex operations start at once ([#9008](https://github.com/getpaseo/paseo/pull/9008) by [@colonelpanic8](https://github.com/colonelpanic8), [@michaelmwu](https://github.com/michaelmwu))
- Fixed Codex reconnect attempts and warnings not appearing in the timeline ([#9370](https://github.com/getpaseo/paseo/pull/9370) by [@whatamelon](https://github.com/whatamelon))
- Fixed OpenCode conversations that were mid-turn during a daemon restart showing idle and ignoring Stop ([#8698](https://github.com/getpaseo/paseo/pull/8698))
- Fixed OpenCode being told you declined a tool call when you sent a message while its approval was pending ([#8477](https://github.com/getpaseo/paseo/pull/8477))
- Fixed reopened Pi conversations missing the messages from before a context compaction ([#8523](https://github.com/getpaseo/paseo/pull/8523))
- Fixed archived Pi chats failing to open with `spawn pi ENOENT` after their working folder was removed ([#8442](https://github.com/getpaseo/paseo/pull/8442) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed reading an archived Pi chat leaving a Pi process running when idle runtime cleanup is disabled ([#8554](https://github.com/getpaseo/paseo/pull/8554) by [@rylwin](https://github.com/rylwin))
- Fixed resumed pi-subagents runs missing from the Subagents track ([#9261](https://github.com/getpaseo/paseo/pull/9261) by [@xxachangxx](https://github.com/xxachangxx))
- Fixed a prompt sent to an ACP agent whose process has exited staying in running forever instead of failing with an error ([#8406](https://github.com/getpaseo/paseo/pull/8406) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed an ACP agent staying stuck on "waiting for permission" after it abandoned an approval request and ended its turn ([#8548](https://github.com/getpaseo/paseo/pull/8548) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed changing the mode of an ACP agent failing with `invalid_params` after the agent sends a config update ([#8912](https://github.com/getpaseo/paseo/pull/8912) by [@a-sh](https://github.com/a-sh))
- Fixed Paseo showing and saving an unavailable model after selecting it on a running ACP agent ([#8957](https://github.com/getpaseo/paseo/pull/8957))
- Fixed importing a session switching it from its own model to the provider's default model ([#8948](https://github.com/getpaseo/paseo/pull/8948))
- Fixed a message from another agent cancelling the recipient's pending question or approval before you could answer it ([#8453](https://github.com/getpaseo/paseo/pull/8453) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed an agent never being notified of completion after sending a prompt to a closed or archived agent on a connected host ([#8575](https://github.com/getpaseo/paseo/pull/8575))
- Fixed creating a child agent failing with "Caller agent not found" after a daemon restart until the parent chat had been opened ([#8714](https://github.com/getpaseo/paseo/pull/8714))
- Fixed an agent still showing as failed after it resumed from a provider error and completed its next turn ([#8083](https://github.com/getpaseo/paseo/pull/8083) by [@luoph](https://github.com/luoph))
- Fixed a detached subagent still showing under its archived parent until refresh ([#8903](https://github.com/getpaseo/paseo/pull/8903) by [@luoph](https://github.com/luoph))
- Fixed opening an agent failing with "Working directory does not exist" instead of showing its saved conversation ([#8737](https://github.com/getpaseo/paseo/pull/8737))
- Fixed the daemon re-reading all archived agent and workspace history on every workspace update ([#8735](https://github.com/getpaseo/paseo/pull/8735))
- Fixed the daemon repeatedly running Git commands in a workspace folder that was deleted while its file watcher was in fallback polling ([#8462](https://github.com/getpaseo/paseo/pull/8462) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed workspace service connections staying open after the browser tab closes or reloads ([#8421](https://github.com/getpaseo/paseo/pull/8421) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed the daemon web UI answering missing `/.well-known/*` requests with the app page instead of a 404 ([#8622](https://github.com/getpaseo/paseo/pull/8622) by [@HomicideZero](https://github.com/HomicideZero))
- Fixed schedules accepting cron steps after a single number, such as `0/15 * * * *`, and running them hourly; they are now rejected ([#8607](https://github.com/getpaseo/paseo/pull/8607) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed cron schedules that set both day-of-month and day-of-week running only when both matched instead of when either matches ([#8611](https://github.com/getpaseo/paseo/pull/8611) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed `paseo logs --json` printing the plain-text transcript instead of JSON ([#8589](https://github.com/getpaseo/paseo/pull/8589) by [@hadan8977](https://github.com/hadan8977))
- Fixed the `create_agent` tool not telling agents that creating an agent on another provider needs a mode ([#8483](https://github.com/getpaseo/paseo/pull/8483) by [@guerinnoah](https://github.com/guerinnoah))
- Fixed terminals failing to open on Windows machines where Windows PowerShell cannot run `Get-CimInstance` ([#8818](https://github.com/getpaseo/paseo/pull/8818))
- Fixed the terminal typing its version reply into the shell when a program queries the terminal version ([#8419](https://github.com/getpaseo/paseo/pull/8419) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed a finger drag in the web terminal scrolling history about twice as far as the drag ([#8776](https://github.com/getpaseo/paseo/pull/8776) by [@sinomoe](https://github.com/sinomoe))
- Fixed mouse scrolling in terminal programs such as Copilot CLI stopping after switching away from the terminal and back ([#9004](https://github.com/getpaseo/paseo/pull/9004) by [@imink](https://github.com/imink))
- Fixed dropping several files onto a remote terminal pasting their paths with no space between them ([#8946](https://github.com/getpaseo/paseo/pull/8946) by [@sebastianarena](https://github.com/sebastianarena))
- Fixed the `browser_fill` tool reporting success without updating React-controlled inputs and textareas ([#9022](https://github.com/getpaseo/paseo/pull/9022))
- Fixed `browser_evaluate` failing on pages whose Content Security Policy omits `unsafe-eval` ([#8973](https://github.com/getpaseo/paseo/pull/8973) by [@amustapha](https://github.com/amustapha))
- Fixed `browser_logs` omitting the HTTP status of each network request ([#8956](https://github.com/getpaseo/paseo/pull/8956) by [@amustapha](https://github.com/amustapha))

### Plugins

- Added plugin subscriptions, which stream live events from the daemon to a plugin's panels, and binary (`Uint8Array`) payloads for plugin RPCs and events ([#8527](https://github.com/getpaseo/paseo/pull/8527))
- Added an agent's background task count (`backgroundWork.count`) and `background` flag to plugin agent snapshots, and a `background` flag to agent hooks ([#9362](https://github.com/getpaseo/paseo/pull/9362))
- Changed Settings → Plugins to open a plugin's settings from a cog button, with a tab per settings screen ([#8675](https://github.com/getpaseo/paseo/pull/8675))
- Added an upward chevron to plugin composer pills that open a menu or popover ([#8673](https://github.com/getpaseo/paseo/pull/8673))
- Changed daemon startup to launch configured plugins concurrently instead of one after another ([#8427](https://github.com/getpaseo/paseo/pull/8427) by [@DAnaeto](https://github.com/DAnaeto))
- Fixed registry plugin installs failing with "npm artifact changed since review" when the host's npm uses a registry mirror ([#8756](https://github.com/getpaseo/paseo/pull/8756) by [@tlipoca9](https://github.com/tlipoca9))
- Fixed a plugin the daemon terminated for an invalid message staying listed with no exit reported ([#9285](https://github.com/getpaseo/paseo/pull/9285) by [@Brandon168](https://github.com/Brandon168))
- Fixed ACP provider plugins dropping the token usage an agent reports in its prompt response ([#9396](https://github.com/getpaseo/paseo/pull/9396) by [@Myasuka](https://github.com/Myasuka))
- Fixed the published `@getpaseo/*` npm packages declaring no license; they now declare Apache-2.0 ([#7816](https://github.com/getpaseo/paseo/pull/7816) by [@mdlawson](https://github.com/mdlawson), [@ragokan](https://github.com/ragokan))
- Fixed Collapse turns leaving a turn open, or folding to an earlier reply, when a plugin renders the final reply ([#8811](https://github.com/getpaseo/paseo/pull/8811) by [@geoqiao](https://github.com/geoqiao))
- Fixed plugin screens showing "This plugin surface is unavailable" while the plugin catalog is still loading after an app reload ([#8123](https://github.com/getpaseo/paseo/pull/8123) by [@vs-tahir](https://github.com/vs-tahir))
- Fixed the Workspaces list being pushed out of the mobile sidebar on short screens when plugins add many navigation items ([#8727](https://github.com/getpaseo/paseo/pull/8727) by [@jaredwang](https://github.com/jaredwang))
- Fixed timeline plugins not receiving the sender, event and original text on agent-message tool calls ([#8492](https://github.com/getpaseo/paseo/pull/8492) by [@RRD-dev](https://github.com/RRD-dev), [@luoph](https://github.com/luoph))
- Fixed plugin RPCs failing when their input or output schema uses a transform ([#8550](https://github.com/getpaseo/paseo/pull/8550))

### Breaking

- Removed the deprecated `agent.turn.after.timeline` SDK field, which always returned an empty list ([#9573](https://github.com/getpaseo/paseo/pull/9573) by [@jtomaszewski](https://github.com/jtomaszewski))

### Notes

- Update both the host and app to use the plugin gallery, background tasks, Change base, archive undo, background agents, plugin subscriptions and fx
- Plugin authors reading `agent.turn.after.timeline` must use `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })` and filter entries by `event.turnId`
- Archive undo restores the workspace, not uncommitted files removed with its worktree

## 0.15.4 - 2026-11-10

### Added

- Added Claude Fable 5.2 and Mythos 5.2 with medium default effort ([#9233](https://github.com/getpaseo/paseo/pull/9233) by [@gengjiawen](https://github.com/gengjiawen), [@gudcks](https://github.com/gudcks))

### Notes

- Both models require Claude Code 2.1.321 or newer; Mythos 5.2 appears only when Claude Code advertises access

## 0.15.3 - 2026-11-06

### Fixed

- Fixed conversation text becoming blurred when opening or dismissing the keyboard on iOS 26+ ([#8918](https://github.com/getpaseo/paseo/pull/8918) by [@dgreensp](https://github.com/dgreensp))

## 0.15.2 - 2026-11-05

### Added

- Added a first-run setup on Paseo Desktop and web that walks new users through theme, providers, projects, agent orchestration and the mobile app, with Settings → General → Show setup again to reopen it ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- Added project suggestions from the folders where you ran Claude Code, Codex, OpenCode or Pi, shown in the setup Projects step ([#8363](https://github.com/getpaseo/paseo/pull/8363))

### Improved

- Changed the theme picker to a grid of tiles with a preview of each theme ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- Replaced the "Loading…" text in Providers settings with skeleton rows ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- Changed controls to two sizes: default controls are 32px tall on desktop and 44px on phones, and compact controls are 28px ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- Changed first launch to go from the loading screen straight into setup instead of showing the empty home first ([#8824](https://github.com/getpaseo/paseo/pull/8824))
- Changed dialogs on desktop and web to fade in over about 160ms ([#8824](https://github.com/getpaseo/paseo/pull/8824))
- Changed modal and sheet backgrounds to match the screen background ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- Changed documentation links in Settings sections to a `Label ↗` link beside the section title ([#8363](https://github.com/getpaseo/paseo/pull/8363))

## 0.15.1 - 2026-11-05

### Fixed

- Fixed the daemon failing to start when the terminal worker cannot read its own process identity, which left Paseo Desktop without a daemon on Windows machines where Windows PowerShell 5.1 cannot run `Get-CimInstance` ([#8810](https://github.com/getpaseo/paseo/pull/8810))

## 0.15.0 - 2026-11-03

Daemon restarts now keep terminal programs running. Interrupted agents can resume in their existing conversations when you turn on agent recovery.

Mobile terminals have native rendering and draggable text-selection handles. Reconnecting restores up to 10,000 lines of terminal history.

Worktree setup can copy ignored files and use plugin-defined locations before agents start.

### Added

- Insert known agent commands from replies into the Composer draft ([#8371](https://github.com/getpaseo/paseo/pull/8371))
- Reuse running OpenCode v2 services ([#7435](https://github.com/getpaseo/paseo/pull/7435) by [@mcowger](https://github.com/mcowger))
- Kept terminal programs running across daemon restarts, crashes and supported updates ([#7644](https://github.com/getpaseo/paseo/pull/7644), [#8155](https://github.com/getpaseo/paseo/pull/8155) by [@sebastianarena](https://github.com/sebastianarena))
- Added an opt-in setting to resume interrupted agents in their existing conversations after a host restart ([#8127](https://github.com/getpaseo/paseo/pull/8127), [#8619](https://github.com/getpaseo/paseo/pull/8619) by [@coolwindX](https://github.com/coolwindX), [@suntianc](https://github.com/suntianc))
- Added draggable terminal text-selection handles on iOS and Android ([#8348](https://github.com/getpaseo/paseo/pull/8348))
- Let phones and tablets rotate with the system orientation setting ([#8256](https://github.com/getpaseo/paseo/pull/8256) by [@magiclaw](https://github.com/magiclaw), [@yzim](https://github.com/yzim))
- Copy ignored files selected by `.worktreeinclude` into new worktrees before setup and agents start ([#8100](https://github.com/getpaseo/paseo/pull/8100) by [@cprecioso](https://github.com/cprecioso))
- Added daemon-wide support for `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` ([#8177](https://github.com/getpaseo/paseo/pull/8177))
- Fetch usage only while displayed, with a host setting to disable usage checks entirely ([#8181](https://github.com/getpaseo/paseo/pull/8181))

### Improved

- Replaced mobile terminal text rendering to align CJK characters, emoji, styled text and the cursor with terminal columns ([#8336](https://github.com/getpaseo/paseo/pull/8336), [#8375](https://github.com/getpaseo/paseo/pull/8375))
- Restore the configured terminal scrollback on reconnect, up to 10,000 retained lines ([#8282](https://github.com/getpaseo/paseo/pull/8282) by [@DrakenKor](https://github.com/DrakenKor), [@lennartschoch](https://github.com/lennartschoch))
- Load paginated Codex histories when importing or reopening sessions ([#8171](https://github.com/getpaseo/paseo/pull/8171) by [@dundunHa](https://github.com/dundunHa), [@hr95savage](https://github.com/hr95savage))
- Stopped rereading and retaining an unused copy of Codex history when reopening a cached chat ([#8132](https://github.com/getpaseo/paseo/pull/8132))
- Split large daemon responses across relay frames instead of disconnecting at the frame limit ([#8302](https://github.com/getpaseo/paseo/pull/8302))
- Truncate oversized chat entries before sending them to the app, including large tool results and embedded data ([#8274](https://github.com/getpaseo/paseo/pull/8274))
- Show subagent activity in its own panel instead of duplicating it inside the parent’s tool card ([#8276](https://github.com/getpaseo/paseo/pull/8276))
- Show exact usage reset times alongside more precise countdowns ([#8162](https://github.com/getpaseo/paseo/pull/8162))

### Plugins

- Fixed discarded messages returning after rewinding plugin conversations ([#8368](https://github.com/getpaseo/paseo/pull/8368) by [@mcowger](https://github.com/mcowger), [@omercnet](https://github.com/omercnet))
- Reduced plugin downloads with smaller client bundles and a cache reused across reconnects and app launches ([#8040](https://github.com/getpaseo/paseo/pull/8040), [#8076](https://github.com/getpaseo/paseo/pull/8076) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Preserved plugin screens and local state during temporary host disconnections ([#8105](https://github.com/getpaseo/paseo/pull/8105) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Let plugins choose worktree locations and creation options through `worktree.create.before` ([#8117](https://github.com/getpaseo/paseo/pull/8117) by [@mcowger](https://github.com/mcowger))
- Added `server.addHook` with an awaited `worktree.create.after` hook before workspace setup and agents start ([#8081](https://github.com/getpaseo/paseo/pull/8081))
- Released redundant plugin streaming snapshots instead of retaining them for the session’s lifetime ([#7675](https://github.com/getpaseo/paseo/pull/7675) by [@suntianc](https://github.com/suntianc))

### Fixed

- Fixed rewinding Claude conversations to messages sent during an active turn ([#8372](https://github.com/getpaseo/paseo/pull/8372) by [@tieo](https://github.com/tieo))
- Fixed duplicate rows and missing replies when resuming Claude subagents after reopening a session ([#8408](https://github.com/getpaseo/paseo/pull/8408) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- Fixed Codex agents created without a prompt failing after their runtime reopens ([#8393](https://github.com/getpaseo/paseo/pull/8393) by [@babo-jeonguk](https://github.com/babo-jeonguk))
- Fixed newly running agents appearing as finished immediately after creation ([#8396](https://github.com/getpaseo/paseo/pull/8396) by [@luoph](https://github.com/luoph))
- Fixed ACP startup exits waiting for a timeout instead of reporting the process error ([#8384](https://github.com/getpaseo/paseo/pull/8384) by [@Peanut-HZM](https://github.com/Peanut-HZM))
- Fixed skills missing from new ACP agents when commands arrive in multiple batches ([#8387](https://github.com/getpaseo/paseo/pull/8387) by [@Peanut-HZM](https://github.com/Peanut-HZM))
- Fixed sidebar titles and statuses stopping updates after directory subscriptions are released ([#8403](https://github.com/getpaseo/paseo/pull/8403) by [@ragokan](https://github.com/ragokan))
- Kept the open workspace visible in collapsed sidebar groups ([#8395](https://github.com/getpaseo/paseo/pull/8395) by [@0xroylee](https://github.com/0xroylee))
- Fixed relative chat links opening missing files instead of files in nested repositories ([#8361](https://github.com/getpaseo/paseo/pull/8361) by [@apple-ouyang](https://github.com/apple-ouyang))
- Accepted host:port and pasted URLs in the Direct connection Host field ([#8223](https://github.com/getpaseo/paseo/pull/8223) by [@DaydreamCoding](https://github.com/DaydreamCoding))
- Fixed terminal Ctrl+V paste over plain HTTP on non-Mac keyboards ([#8230](https://github.com/getpaseo/paseo/pull/8230) by [@DaydreamCoding](https://github.com/DaydreamCoding))
- Stopped failed history loads from repeatedly reopening the provider, with Retry available in the chat ([#8278](https://github.com/getpaseo/paseo/pull/8278))
- Fixed Claude settings files being discarded when Paseo adds its own launch settings ([#8148](https://github.com/getpaseo/paseo/pull/8148) by [@yayugu](https://github.com/yayugu))
- Fixed steering messages replacing a turn that was still starting and losing its original prompt ([#6192](https://github.com/getpaseo/paseo/pull/6192))
- Fixed Pi tool-result images missing during streaming and after reopening the chat ([#8280](https://github.com/getpaseo/paseo/pull/8280) by [@duyiliu](https://github.com/duyiliu))
- Fixed completed `edxeth/pi-subagents` children remaining marked as working ([#8176](https://github.com/getpaseo/paseo/pull/8176) by [@Zeno2019](https://github.com/Zeno2019))
- Fixed Claude background subagent status after reopening a conversation ([#6259](https://github.com/getpaseo/paseo/pull/6259))
- Fixed reused plugin subagents showing their previous completed status during new work ([#8080](https://github.com/getpaseo/paseo/pull/8080) by [@bccy](https://github.com/bccy))
- Fixed custom Codex providers with reserved names such as `ollama` ([#6954](https://github.com/getpaseo/paseo/pull/6954) by [@mr860819](https://github.com/mr860819))
- Fixed the MiniMax Code catalog command failing to select an executable ([#8201](https://github.com/getpaseo/paseo/pull/8201) by [@Peanut-HZM](https://github.com/Peanut-HZM))
- Fixed Android keeping the wrong layout after folding or unfolding while backgrounded ([#8285](https://github.com/getpaseo/paseo/pull/8285))
- Fixed Android workspace layouts and header fades retaining their old size after rotation ([#8349](https://github.com/getpaseo/paseo/pull/8349), [#8377](https://github.com/getpaseo/paseo/pull/8377))
- Fixed chat reconnecting and updating status being hidden behind the header on iOS and Android phones ([#8568](https://github.com/getpaseo/paseo/pull/8568))
- Fixed deleted agents leaving unclosable tabs in another window ([#8248](https://github.com/getpaseo/paseo/pull/8248) by [@loganmeyer](https://github.com/loganmeyer))
- Fixed transcript text retaining old theme colors after the theme changes while the window is hidden ([#8199](https://github.com/getpaseo/paseo/pull/8199) by [@Nurshot](https://github.com/Nurshot), [@dansabin](https://github.com/dansabin))
- Fixed web menus snapping back to their loading size after content arrives ([#8180](https://github.com/getpaseo/paseo/pull/8180) by [@babo-jeonguk](https://github.com/babo-jeonguk))
- Fixed split dividers drifting ahead of or behind the pointer while dragging ([#6011](https://github.com/getpaseo/paseo/pull/6011))
- Fixed delayed native filesystem watcher startup leaving Git updates unobserved ([#8107](https://github.com/getpaseo/paseo/pull/8107))
- Fixed bundled skill arguments being passed incorrectly to Codex and Pi ([#8252](https://github.com/getpaseo/paseo/pull/8252) by [@AspireOne](https://github.com/AspireOne))

### Notes

- The first upgrade from 0.14.0 still closes terminals; terminal preservation starts once the new daemon is installed, and Windows desktop app upgrades still close them
- Agent recovery is off by default; turn on **Resume agents after restart** in Host settings → Agents to send `Resume working.` or your own prompt
- Before downgrading to 0.14.0, restore a backed-up `config.json` or remove the saved agent-resume and usage-check settings

## 0.14.0 - 2026-10-29

Plugins can now add tools to individual agents and configure their MCP servers when sessions open.

Completed conversation turns can be collapsed into summaries and expanded to read the full exchange.

Voice settings now let you configure speech providers and download local models with one tap, including SenseVoice and Whisper for Chinese dictation. Voice mode is now opt-in.

### Added

- Let plugins give tools to specific agents ([#7938](https://github.com/getpaseo/paseo/pull/7938))
- Added Chat display settings that group tool calls or collapse completed conversation turns ([#7785](https://github.com/getpaseo/paseo/pull/7785), [#7990](https://github.com/getpaseo/paseo/pull/7990), [#8026](https://github.com/getpaseo/paseo/pull/8026), [#8042](https://github.com/getpaseo/paseo/pull/8042), [#8109](https://github.com/getpaseo/paseo/pull/8109) by [@akaready](https://github.com/akaready), [@Dey11](https://github.com/Dey11), [@Sebeb](https://github.com/Sebeb), [@Waishnav](https://github.com/Waishnav))
- Let plugins add MCP servers whenever an agent session opens ([#7983](https://github.com/getpaseo/paseo/pull/7983))
- Added downloadable local speech models in Voice settings, including SenseVoice and Whisper for Chinese dictation ([#7295](https://github.com/getpaseo/paseo/pull/7295))
- Added a choice of Enter or ⌘/Ctrl+Enter to send messages ([#5503](https://github.com/getpaseo/paseo/pull/5503) by [@lukelabonte](https://github.com/lukelabonte))
- Added sent-message recall with Up and Down in an empty web or desktop Composer ([#7710](https://github.com/getpaseo/paseo/pull/7710))
- Added long-press Send to queue a message or send it immediately ([#7897](https://github.com/getpaseo/paseo/pull/7897) by [@bjspi](https://github.com/bjspi))
- Added project-specific editor choices, including Xcode on macOS ([#7898](https://github.com/getpaseo/paseo/pull/7898) by [@kinoroy](https://github.com/kinoroy))

### Improved

- Release eligible agent runtimes after one idle hour, resuming the saved session on the next prompt ([#7782](https://github.com/getpaseo/paseo/pull/7782))
- Added a link back to the parent in subagent panes ([#7784](https://github.com/getpaseo/paseo/pull/7784))
- Opened subagents in place of the subagent list on phones, with Back returning to the list ([#8093](https://github.com/getpaseo/paseo/pull/8093))
- Added clickable links and selectable descriptions to question cards ([#7419](https://github.com/getpaseo/paseo/pull/7419) by [@NoSync](https://github.com/NoSync))
- Kept large Import session lists responsive on web ([#7872](https://github.com/getpaseo/paseo/pull/7872) by [@royenheart](https://github.com/royenheart))
- Enlarged project and workspace menu buttons on phones ([#7928](https://github.com/getpaseo/paseo/pull/7928))
- Stopped hidden chats from rendering incoming text updates ([#7901](https://github.com/getpaseo/paseo/pull/7901))
- Reduced stalls when highlighting and wrapping large diffs ([#8006](https://github.com/getpaseo/paseo/pull/8006), [#7945](https://github.com/getpaseo/paseo/pull/7945))
- Reduced daemon stalls when opening and paging large Claude and OMP histories ([#7789](https://github.com/getpaseo/paseo/pull/7789), [#7940](https://github.com/getpaseo/paseo/pull/7940), [#7948](https://github.com/getpaseo/paseo/pull/7948), [#7958](https://github.com/getpaseo/paseo/pull/7958) by [@ragokan](https://github.com/ragokan))
- Reduced daemon stalls during plugin builds, image processing and config reloads ([#7967](https://github.com/getpaseo/paseo/pull/7967), [#7954](https://github.com/getpaseo/paseo/pull/7954), [#7959](https://github.com/getpaseo/paseo/pull/7959))
- Reduced blocking filesystem work during workspace and project refreshes ([#7941](https://github.com/getpaseo/paseo/pull/7941), [#7943](https://github.com/getpaseo/paseo/pull/7943), [#7944](https://github.com/getpaseo/paseo/pull/7944))

### Fixed

- Fixed terminal glyph corruption when shared WebGL texture atlases change ([#8013](https://github.com/getpaseo/paseo/pull/8013) by [@donghyeonan](https://github.com/donghyeonan))
- Fixed restored workspaces with no open chat staying on Loading workspace at launch on phones ([#7918](https://github.com/getpaseo/paseo/pull/7918))
- Fixed restored agent tabs appearing in unrelated workspaces ([#7956](https://github.com/getpaseo/paseo/pull/7956) by [@odoo-mvds](https://github.com/odoo-mvds))
- Fixed background Git fetches opening credential prompts ([#8019](https://github.com/getpaseo/paseo/pull/8019))
- Fixed failed SSH tunnels crashing callers with an unhandled EPIPE ([#7876](https://github.com/getpaseo/paseo/pull/7876))
- Fixed brief Windows file locks preventing atomic saves ([#7955](https://github.com/getpaseo/paseo/pull/7955))
- Fixed large ACP terminal output blocking daemon requests ([#7953](https://github.com/getpaseo/paseo/pull/7953) by [@bbtfr](https://github.com/bbtfr))
- Fixed messages sent during Pi manual compaction failing instead of waiting ([#7848](https://github.com/getpaseo/paseo/pull/7848) by [@itssimon](https://github.com/itssimon))
- Fixed late tool updates creating duplicate rows during overlapping turns ([#8010](https://github.com/getpaseo/paseo/pull/8010) by [@luoph](https://github.com/luoph))
- Fixed plugin ACP reasoning appearing inside assistant replies when message IDs match ([#7272](https://github.com/getpaseo/paseo/pull/7272) by [@cncolder](https://github.com/cncolder))
- Fixed outside-folder links replacing Files with an access error ([#7726](https://github.com/getpaseo/paseo/pull/7726) by [@jtomaszewski](https://github.com/jtomaszewski))
- Fixed command suggestions overlapping a growing Composer on phones ([#7910](https://github.com/getpaseo/paseo/pull/7910))
- Fixed bare Markdown URLs losing ports or stopping at colons in paths ([#7859](https://github.com/getpaseo/paseo/pull/7859) by [@mariotaku](https://github.com/mariotaku))
- Fixed inline code sizing inside emphasis, links and headings ([#7889](https://github.com/getpaseo/paseo/pull/7889), [#8088](https://github.com/getpaseo/paseo/pull/8088))
- Fixed compact navigation sizes and a cramped Settings detail pane in docked windows 600–719 wide ([#8052](https://github.com/getpaseo/paseo/pull/8052) by [@zeyugao](https://github.com/zeyugao))
- Fixed Settings losing the selected host or sidebar scroll position between sections ([#7893](https://github.com/getpaseo/paseo/pull/7893), [#7899](https://github.com/getpaseo/paseo/pull/7899) by [@bingqilinweimaotai](https://github.com/bingqilinweimaotai), [@wangnan0916](https://github.com/wangnan0916))
- Fixed OpenCode v2 subagent rows missing model and token details ([#7799](https://github.com/getpaseo/paseo/pull/7799) by [@Davnn1](https://github.com/Davnn1))
- Fixed file-link tooltips staying over the preview after leaving a chat ([#7842](https://github.com/getpaseo/paseo/pull/7842))
- Fixed model discovery errors touching the model picker edges ([#8039](https://github.com/getpaseo/paseo/pull/8039) by [@ilteoood](https://github.com/ilteoood))
- Fixed model selectors staying open over Settings ([#7783](https://github.com/getpaseo/paseo/pull/7783) by [@ragokan](https://github.com/ragokan))

### Notes

- Voice mode now defaults to off; enable it in Voice settings
- If environment variables select OpenAI speech, move keys and endpoints stored only in legacy `providers.openai` into Voice settings
- Before downgrading to 0.13.2, restore a backed-up `config.json` or convert speech credentials and idle-cleanup settings saved by 0.14.0
- Install the optional [Claude Code entrypoint plugin](https://paseo.sh/plugins/getpaseo/claude-code-entrypoint-env) to launch Claude sessions with `CLAUDE_CODE_ENTRYPOINT=Paseo`, a community workaround for subscription limits draining faster ([#7976](https://github.com/getpaseo/paseo/pull/7976), [#8164](https://github.com/getpaseo/paseo/pull/8164) by [@david828019-oss](https://github.com/david828019-oss))

## 0.13.2 - 2026-10-26

### Fixed

- Fixed repeated Android animation exceptions for views that have already unmounted ([#7907](https://github.com/getpaseo/paseo/pull/7907))
- Fixed the Android animation run loop continuing while the app is in the background ([#7914](https://github.com/getpaseo/paseo/pull/7914))
- Fixed finished Android chat messages being remeasured during streaming updates ([#7914](https://github.com/getpaseo/paseo/pull/7914))
- Fixed bottom sheets retaining window-size listeners after closing ([#7914](https://github.com/getpaseo/paseo/pull/7914))

## 0.13.1 - 2026-10-26

### Fixed

- Fixed a startup crash with Show background enabled and eight or more workspaces in a project ([#7896](https://github.com/getpaseo/paseo/pull/7896) by [@budivoogt](https://github.com/budivoogt))

## 0.13.0 - 2026-10-24

Foldable phone layouts, agents that delegate work to other machines, plugin file panels, and plugin translations.

Connect your daemon to another machine, then ask an agent to delegate work there:

```sh
paseo host add 192.168.1.20:6767 --label studio
paseo host add 'ssh://me@build-box' --label build-box
paseo host add 'relay://...' --label laptop
```

### Added

- Added support for foldable phones such as iPhone Duo, which switch to the wide layout when unfolded ([#7424](https://github.com/getpaseo/paseo/pull/7424), [#7705](https://github.com/getpaseo/paseo/pull/7705))
- Added connected hosts, so agents can create, prompt and monitor agents on other machines and see them in the Subagents track ([#7370](https://github.com/getpaseo/paseo/pull/7370), [#7593](https://github.com/getpaseo/paseo/pull/7593))
- Added paseo.sh in Simplified Chinese at [paseo.sh/zh-CN](https://paseo.sh/zh-CN) ([#7373](https://github.com/getpaseo/paseo/pull/7373))
- Added All changes to the Changes pane as the default, showing committed and uncommitted work since the branch base in one diff ([#7576](https://github.com/getpaseo/paseo/pull/7576))
- Added Implement with Auto mode to Claude plan approvals when Auto was on before Plan ([#7453](https://github.com/getpaseo/paseo/pull/7453))
- Added pasting images and dropping files into terminals, so agent TUIs such as Claude Code and Codex can read them, including on remote hosts ([#3795](https://github.com/getpaseo/paseo/pull/3795) by [@gerardbalaoro](https://github.com/gerardbalaoro))

### Improved

- Changed sidebar workspaces to sort by Created, with Last prompt and Manual under Display → Sort ([#7635](https://github.com/getpaseo/paseo/pull/7635), [#7771](https://github.com/getpaseo/paseo/pull/7771))
- Changed long project groups in the sidebar to show seven workspaces plus any that need attention or are working, with Show more for the rest ([#7635](https://github.com/getpaseo/paseo/pull/7635))
- Changed Command Center agent and workspace results to show the same icons and status as tabs and the sidebar ([#7690](https://github.com/getpaseo/paseo/pull/7690))
- Changed Manual metadata generation to use only the models you chose, without falling back to the defaults ([#7611](https://github.com/getpaseo/paseo/pull/7611))
- Changed the Host field on New workspace to always show, with Add host at the end of its menu ([#7580](https://github.com/getpaseo/paseo/pull/7580))
- Changed Explorer to use the same tabs and launcher on phones, tablets and desktop ([#7424](https://github.com/getpaseo/paseo/pull/7424))
- Changed Explorer tabs on phones to keep full labels and scroll, with Close moved to the long-press menu ([#7589](https://github.com/getpaseo/paseo/pull/7589))
- Changed relay connections to require the daemon password when the daemon has one; re-add relay hosts saved without it ([#7668](https://github.com/getpaseo/paseo/pull/7668) by [@nickmaglowsch](https://github.com/nickmaglowsch))
- Kept the sidebar open on phones when you cancel Search, Import session or Add project ([#7693](https://github.com/getpaseo/paseo/pull/7693))
- Updated pinned ACP agents to their latest releases ([#7781](https://github.com/getpaseo/paseo/pull/7781) by [@JunWeiUp](https://github.com/JunWeiUp), [@LouisDeconinck](https://github.com/LouisDeconinck))
- Removed the legacy terminal renderer; iOS and Android always use the native terminal renderer ([#7639](https://github.com/getpaseo/paseo/pull/7639))
- Changed usage rows to say whether a percentage is used or remaining, in the app's language ([#7376](https://github.com/getpaseo/paseo/pull/7376) by [@michaelmwu](https://github.com/michaelmwu))
- Changed an agent's report and its finish notification to reach the parent agent as one message ([#7561](https://github.com/getpaseo/paseo/pull/7561))
- Stopped sending workspace setup output to apps that are not showing that workspace's Setup panel ([#7407](https://github.com/getpaseo/paseo/pull/7407), [#7473](https://github.com/getpaseo/paseo/pull/7473))
- Paused status ring animations inside hidden panels on iOS and Android ([#7423](https://github.com/getpaseo/paseo/pull/7423) by [@peterkeen](https://github.com/peterkeen))
- Reduced app startup work by loading only the selected language's translations ([#7410](https://github.com/getpaseo/paseo/pull/7410) by [@colonelpanic8](https://github.com/colonelpanic8))
- Removed repeated workspace layout saves when nothing changed ([#7358](https://github.com/getpaseo/paseo/pull/7358) by [@colonelpanic8](https://github.com/colonelpanic8))

### Plugins

- Added [file panels](https://paseo.sh/docs/plugins/reference#file-panels), so a plugin can open matching files in the file tab, such as a PDF viewer or a rich Markdown editor ([#7411](https://github.com/getpaseo/paseo/pull/7411), [#7366](https://github.com/getpaseo/paseo/pull/7366), [#7614](https://github.com/getpaseo/paseo/pull/7614))
- Added `useTabState` for per-tab panel state that survives reloads, and `addAgentPanel`; workspace, agent and file panels share the `workspaceId`, `params`, `revision` and `tab` props ([#7685](https://github.com/getpaseo/paseo/pull/7685))
- Added [plugin translations](https://paseo.sh/docs/plugins/reference#runtime-translations), so plugin content and labels follow the app's language ([#7478](https://github.com/getpaseo/paseo/pull/7478))
- Added translated plugin listings through `translations` in `paseo-plugin.json` and `OVERVIEW.zh-CN.md` ([#7373](https://github.com/getpaseo/paseo/pull/7373))
- Added `Markdown` to `@getpaseo/plugin/client/ui` to render Markdown with Paseo's renderer ([#7579](https://github.com/getpaseo/paseo/pull/7579))
- Added inline SVG and component icons to every plugin `icon` ([#7368](https://github.com/getpaseo/paseo/pull/7368))
- Changed every plugin UI import to `@getpaseo/plugin/client/ui`; the previous entry point, including `useRevealedText`, still works and is deprecated ([#7474](https://github.com/getpaseo/paseo/pull/7474), [#7780](https://github.com/getpaseo/paseo/pull/7780) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev), [@mcowger](https://github.com/mcowger))
- Deprecated the panel `context` and `agentId` props and `addWorkspacePanel`'s `context` field; use `params.agentId` and `addAgentPanel` ([#7685](https://github.com/getpaseo/paseo/pull/7685))
- Changed turn-ended hooks to send an empty `timeline`; fetch recent history with `timeline.refetch` instead ([#7477](https://github.com/getpaseo/paseo/pull/7477))
- Fixed plugin header buttons missing on phones and narrow windows; they now appear in the workspace ··· menu ([#7630](https://github.com/getpaseo/paseo/pull/7630))
- Fixed reopened ACP plugin agents showing an empty chat ([#7717](https://github.com/getpaseo/paseo/pull/7717) by [@nistream](https://github.com/nistream))
- Fixed notification timeline transformers failing to load with "invalid item type: notification" ([#7582](https://github.com/getpaseo/paseo/pull/7582) by [@Gavinchen92](https://github.com/Gavinchen92))

### Fixed

- Fixed agents showing as running after a daemon restart ([#7573](https://github.com/getpaseo/paseo/pull/7573))
- Fixed parent agents never hearing from `notifyOnFinish` children after a daemon restart ([#7683](https://github.com/getpaseo/paseo/pull/7683))
- Fixed opening a large Claude session showing an empty chat or crashing the daemon ([#7431](https://github.com/getpaseo/paseo/pull/7431) by [@ZouYusheng](https://github.com/ZouYusheng))
- Fixed Import session crashing the daemon with large Claude histories ([#7626](https://github.com/getpaseo/paseo/pull/7626) by [@lanej](https://github.com/lanej))
- Fixed hosts staying in Error when the direct connection drops instead of switching to a saved relay connection ([#7616](https://github.com/getpaseo/paseo/pull/7616) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed tapping a notification opening a stale workspace on iOS, and Android reopening the notification's agent on every app reopen ([#7612](https://github.com/getpaseo/paseo/pull/7612) by [@kassamkhoja](https://github.com/kassamkhoja))
- Fixed sidebar PR status and checks disappearing after the app reconnects ([#7638](https://github.com/getpaseo/paseo/pull/7638))
- Fixed workspace diff stats and merged-PR auto-archive missing updates while no app was showing the workspace ([#7681](https://github.com/getpaseo/paseo/pull/7681))
- Fixed the `/` and `@` picker on iPhone covering the composer and hiding its best match behind the keyboard ([#7679](https://github.com/getpaseo/paseo/pull/7679) by [@masz77](https://github.com/masz77))
- Fixed reopening a workspace marked unread on a phone leaving its agent stuck loading ([#7608](https://github.com/getpaseo/paseo/pull/7608))
- Fixed a new workspace's pin or title disappearing from the sidebar until the next update ([#7758](https://github.com/getpaseo/paseo/pull/7758) by [@stv1024](https://github.com/stv1024))
- Fixed Claude background command notifications appearing twice after a daemon restart ([#7737](https://github.com/getpaseo/paseo/pull/7737))
- Fixed voice replies skipping later sentences with OpenAI-compatible speech servers ([#7756](https://github.com/getpaseo/paseo/pull/7756) by [@grueneisfabian](https://github.com/grueneisfabian))
- Fixed Cursor usage showing bonus spend as overage instead of the quota percentages ([#7778](https://github.com/getpaseo/paseo/pull/7778) by [@kbitz](https://github.com/kbitz), [@stackia](https://github.com/stackia))
- Fixed the Android tablet taskbar covering the sidebar's Add project, Hosts, Help and Settings ([#7768](https://github.com/getpaseo/paseo/pull/7768))
- Fixed Command Center jumping back to the selected result while you scroll ([#7688](https://github.com/getpaseo/paseo/pull/7688))
- Fixed Claude system context appearing as an assistant message in imported or restored chats ([#7590](https://github.com/getpaseo/paseo/pull/7590) by [@khevamann](https://github.com/khevamann), [@rogerluan](https://github.com/rogerluan))
- Fixed saved workspace tabs being lost when leaving or reloading the app right after it loads ([#7547](https://github.com/getpaseo/paseo/pull/7547))
- Fixed relative links in Markdown preview resolving from the workspace root instead of the document's folder ([#7538](https://github.com/getpaseo/paseo/pull/7538))
- Fixed Add image failing with "Failed to select image" on Android after changing the font size ([#7546](https://github.com/getpaseo/paseo/pull/7546) by [@RRD-dev](https://github.com/RRD-dev), [@idoyana](https://github.com/idoyana), [@luoph](https://github.com/luoph))
- Fixed popovers, tooltips and context menus on Android opening one status bar below their trigger ([#7589](https://github.com/getpaseo/paseo/pull/7589))
- Fixed the active Explorer tab being invisible in the light theme ([#7589](https://github.com/getpaseo/paseo/pull/7589))
- Fixed Android showing "Host not found" for untrusted certificates, and TLS advice for hostnames that don't resolve ([#7429](https://github.com/getpaseo/paseo/pull/7429), [#7701](https://github.com/getpaseo/paseo/pull/7701))
- Fixed the keyboard covering focused Settings fields on Android ([#7362](https://github.com/getpaseo/paseo/pull/7362))
- Fixed Pull or Push appearing twice in the compact Changes menu ([#7355](https://github.com/getpaseo/paseo/pull/7355) by [@az33zy](https://github.com/az33zy))
- Fixed Jump to tab and Jump to workspace saving shortcuts that don't end in a number ([#7365](https://github.com/getpaseo/paseo/pull/7365))
- Fixed `paseo agent archive` reporting `AGENT_NOT_FOUND` for agents beyond the first 200 ([#7535](https://github.com/getpaseo/paseo/pull/7535) by [@L4XB](https://github.com/L4XB), [@hteo1337](https://github.com/hteo1337))
- Fixed archived agents reappearing in MCP `list_agents` after their history was read ([#7532](https://github.com/getpaseo/paseo/pull/7532) by [@thomasvan](https://github.com/thomasvan))
- Fixed detached agents created with `notifyOnFinish` never notifying their creator ([#7528](https://github.com/getpaseo/paseo/pull/7528) by [@thomasvan](https://github.com/thomasvan))
- Fixed OpenCode agents being told `notifyOnFinish` defaults to off ([#7383](https://github.com/getpaseo/paseo/pull/7383) by [@gszep](https://github.com/gszep))
- Fixed Pi subagent rows staying running when a resume is refused ([#7369](https://github.com/getpaseo/paseo/pull/7369))
- Fixed Android source builds downloading a second NDK ([#7403](https://github.com/getpaseo/paseo/pull/7403) by [@dwyanewang](https://github.com/dwyanewang))
- Fixed Nix packages reporting the AGPL license instead of Apache-2.0 ([#7415](https://github.com/getpaseo/paseo/pull/7415))

## 0.12.0 - 2026-10-19

Background workspaces, a new Markdown renderer with selection across paragraphs on phones, a reworked phone layout, and more than 120 fixes.

**Before upgrading:** `paseo run --background` is deprecated in favor of `--no-wait`, and `paseo permit allow` and `deny` now exit non-zero when the daemon doesn't confirm within 15 seconds

### Added

- Added background workspaces, hidden from the sidebar unless Show background is on ([#5039](https://github.com/getpaseo/paseo/pull/5039), [#7141](https://github.com/getpaseo/paseo/pull/7141) by [@gpambrozio](https://github.com/gpambrozio), [@marvin-ambrozio](https://github.com/marvin-ambrozio))
- Added a Send feedback button to the diff pane, so review comments reach an agent without opening its chat ([#6455](https://github.com/getpaseo/paseo/pull/6455))
- Added a fullscreen composer on phones ([#6531](https://github.com/getpaseo/paseo/pull/6531), [#6902](https://github.com/getpaseo/paseo/pull/6902), [#6945](https://github.com/getpaseo/paseo/pull/6945), [#6987](https://github.com/getpaseo/paseo/pull/6987), [#7130](https://github.com/getpaseo/paseo/pull/7130), [#7170](https://github.com/getpaseo/paseo/pull/7170))
- Added the sender's name to messages one agent sends another ([#6373](https://github.com/getpaseo/paseo/pull/6373))
- Added Claude Mythos 5.1 when the installed Claude Code advertises it ([#6403](https://github.com/getpaseo/paseo/pull/6403))
- Added option previews to Claude question cards ([#6171](https://github.com/getpaseo/paseo/pull/6171) by [@gabrielgiordan](https://github.com/gabrielgiordan))
- Added `paseo usage` to show account quotas, balances, and reset times from the CLI ([#6474](https://github.com/getpaseo/paseo/pull/6474))

### Improved

- Changed text selection in replies on iOS and Android to cross paragraphs, headings, and lists ([#6973](https://github.com/getpaseo/paseo/pull/6973))
- Added a copy button to code blocks on iOS and Android ([#6973](https://github.com/getpaseo/paseo/pull/6973))
- Changed wide Markdown tables on iOS and Android to scroll sideways ([#6973](https://github.com/getpaseo/paseo/pull/6973))
- Changed phone layouts to a floating header ([#6431](https://github.com/getpaseo/paseo/pull/6431))
- Moved New agent and New terminal on phones into the tab switcher ([#6431](https://github.com/getpaseo/paseo/pull/6431))
- Moved workspace scripts on phones into ⋯ → Scripts, which shows what is running ([#7122](https://github.com/getpaseo/paseo/pull/7122))
- Changed phones to open files and subagents in a closable sheet, with Open as tab for subagents ([#6827](https://github.com/getpaseo/paseo/pull/6827), [#6885](https://github.com/getpaseo/paseo/pull/6885), [#6958](https://github.com/getpaseo/paseo/pull/6958))
- Changed diff comments on phones to open in a sheet instead of an editor inside the code ([#6455](https://github.com/getpaseo/paseo/pull/6455))
- Changed Settings on phones to large tiles grouped into App and Host ([#7129](https://github.com/getpaseo/paseo/pull/7129))
- Changed Command Center to rank workspaces and agents by match and then recency, and to show timestamps, project icons, and highlighted matches ([#7277](https://github.com/getpaseo/paseo/pull/7277))
- Added each Paseo subagent's model, thinking, mode, and context under its title in the subagents list ([#7290](https://github.com/getpaseo/paseo/pull/7290))
- Made subagent rows in the Subagents panel taller on phones, and gave their archive and detach buttons the standard press highlight ([#7364](https://github.com/getpaseo/paseo/pull/7364))
- Changed Paseo tool calls in chats to lead with the action and its context, such as Send message · the first line of the prompt ([#7283](https://github.com/getpaseo/paseo/pull/7283))
- Changed the New workspace form on phones to full-width fields, with Import session in the header ([#7239](https://github.com/getpaseo/paseo/pull/7239))
- Reduced rendering work in long chats while a reply streams ([#7052](https://github.com/getpaseo/paseo/pull/7052) by [@colonelpanic8](https://github.com/colonelpanic8), [#7342](https://github.com/getpaseo/paseo/pull/7342))
- Made reopening the sidebar about 45% faster ([#7157](https://github.com/getpaseo/paseo/pull/7157))
- Made projects and workspaces load faster after the app reconnects ([#7242](https://github.com/getpaseo/paseo/pull/7242))
- Changed messages one agent sends another through the CLI or MCP to steer its running turn instead of interrupting it ([#5164](https://github.com/getpaseo/paseo/pull/5164) by [@derwells](https://github.com/derwells))
- Changed Gitea and Forgejo fork PR checkouts to include the fork owner in the branch name, such as `bob/patch-1` ([#6829](https://github.com/getpaseo/paseo/pull/6829) by [@alexanderadam](https://github.com/alexanderadam))

### Plugins

- Fixed plugins that import Paseo protocol types failing to install with "Could not resolve type dependency" ([#7023](https://github.com/getpaseo/paseo/pull/7023))
- Fixed `providers.waitForReady` throwing in plugins on the mobile app ([#6760](https://github.com/getpaseo/paseo/pull/6760) by [@GeorgeR](https://github.com/GeorgeR))
- Fixed the chat outline not jumping to prompts rendered by a timeline plugin ([#6690](https://github.com/getpaseo/paseo/pull/6690) by [@lukeRRD](https://github.com/lukeRRD))
- Fixed Escape stopping the running agent instead of first closing an open plugin preview ([#7110](https://github.com/getpaseo/paseo/pull/7110) by [@RRD-dev](https://github.com/RRD-dev), [@luoph](https://github.com/luoph))
- Fixed `paseo plugin reload` failing with a 60-second timeout while the reload was still running ([#6306](https://github.com/getpaseo/paseo/pull/6306) by [@Mtuchel](https://github.com/Mtuchel))
- Fixed follow-ups sent while a plugin ACP agent runs failing with "Provider does not support prompt.steer" ([#7270](https://github.com/getpaseo/paseo/pull/7270) by [@simonepri](https://github.com/simonepri))
- Fixed Find showing no matches for prompt text drawn by a timeline plugin ([#7253](https://github.com/getpaseo/paseo/pull/7253) by [@a-grasso](https://github.com/a-grasso))
- Fixed late-loading composer plugin pills covering Copy and Fork after reopening a chat ([#7341](https://github.com/getpaseo/paseo/pull/7341) by [@sholiday](https://github.com/sholiday))

### Fixed

- Fixed iOS replies with list items that render blank, and text that keeps a stale width after a resize or rotation ([#6973](https://github.com/getpaseo/paseo/pull/6973))
- Fixed plugin hosts, the CLI, and the desktop app growing to about 1 GB of memory after running for 30 to 75 minutes ([#6847](https://github.com/getpaseo/paseo/pull/6847) by [@babo-jeonguk](https://github.com/babo-jeonguk))
- Fixed the daemon running out of memory during long OpenCode v2 reply or reasoning streams ([#6262](https://github.com/getpaseo/paseo/pull/6262))
- Fixed archived ACP agents starting a provider process that kept running each time their timeline loaded ([#6766](https://github.com/getpaseo/paseo/pull/6766) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed oversized attachments disconnecting the host in a loop instead of failing with a size error ([#6285](https://github.com/getpaseo/paseo/pull/6285))
- Fixed Download in Files failing on hosts connected over relay, SSH, or a socket ([#6595](https://github.com/getpaseo/paseo/pull/6595) by [@odoo-mvds](https://github.com/odoo-mvds), [@YASICJUNWOO](https://github.com/YASICJUNWOO), [@JrDw0](https://github.com/JrDw0))
- Fixed Changes showing no diff lines with custom Git diff settings, such as `color.diff=always` or an external diff command ([#6536](https://github.com/getpaseo/paseo/pull/6536), [#6562](https://github.com/getpaseo/paseo/pull/6562) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed an incomplete font name in Appearance breaking the app's styling ([#6695](https://github.com/getpaseo/paseo/pull/6695))
- Fixed the Linux desktop window never appearing when the hidden window renders no frames ([#6726](https://github.com/getpaseo/paseo/pull/6726) by [@EhEo](https://github.com/EhEo))
- Fixed opening another agent or workspace stalling while a different agent on the same host is streaming ([#7074](https://github.com/getpaseo/paseo/pull/7074) by [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed the project's New workspace button choosing the first host instead of the active workspace's host ([#7308](https://github.com/getpaseo/paseo/pull/7308))
- Fixed the composer staying focused after switching tabs with keyboard shortcuts in touch browsers ([#7352](https://github.com/getpaseo/paseo/pull/7352))
- Fixed the daemon running out of memory when several directory searches overlap on a large folder tree ([#7265](https://github.com/getpaseo/paseo/pull/7265))
- Fixed dragging the Explorer edge stuttering with several panes open ([#7284](https://github.com/getpaseo/paseo/pull/7284) by [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed agent creation showing an error and a retry draft when the provider rejected the first prompt ([#6379](https://github.com/getpaseo/paseo/pull/6379))
- Fixed new agent drafts staying on "Loading…" when the host is disconnected; they now say "Host is not connected" and keep your draft ([#7303](https://github.com/getpaseo/paseo/pull/7303) by [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed reloading a chat during a streaming reply showing a frozen copy above the live one and dropping the ending ([#7256](https://github.com/getpaseo/paseo/pull/7256))
- Fixed question cards spinning forever when an answer fails to send; they now show the error and keep your answers ([#7098](https://github.com/getpaseo/paseo/pull/7098) by [@xzthemeofsss](https://github.com/xzthemeofsss))
- Fixed parent agents missing the finish notification when a child finished its first turn very quickly ([#6008](https://github.com/getpaseo/paseo/pull/6008) by [@ahmet-izgi](https://github.com/ahmet-izgi))
- Fixed parent agents being told a child finished when its task was stopped or reloaded ([#6660](https://github.com/getpaseo/paseo/pull/6660) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed Codex chats containing U+2028 or U+2029 failing to reopen on Node 24 ([#5999](https://github.com/getpaseo/paseo/pull/5999) by [@grahameger](https://github.com/grahameger), [@jtsang4](https://github.com/jtsang4), [@kotusenka](https://github.com/kotusenka))
- Fixed resumed Codex goals appearing idle and refusing Stop after a continuation ([#7339](https://github.com/getpaseo/paseo/pull/7339) by [@hemaaanth](https://github.com/hemaaanth))
- Fixed Add Project directory search hanging the daemon on macOS when it entered `~/Library` ([#5789](https://github.com/getpaseo/paseo/pull/5789) by [@lardissone](https://github.com/lardissone))
- Fixed New workspace failing with "Invalid mode" when the saved mode isn't offered by the provider ([#5847](https://github.com/getpaseo/paseo/pull/5847) by [@mcowger](https://github.com/mcowger))
- Fixed answering multi-select OpenCode v2 questions failing with "Invalid answer" ([#6149](https://github.com/getpaseo/paseo/pull/6149) by [@gammons](https://github.com/gammons))
- Fixed browser screenshots failing the turn on OpenCode v2 agents ([#6330](https://github.com/getpaseo/paseo/pull/6330))
- Fixed OpenCode v2 agents receiving "HTTP 500" instead of the Paseo tool error ([#6519](https://github.com/getpaseo/paseo/pull/6519))
- Fixed OpenCode agents receiving "HTTP 500" instead of a readable error when they call a Paseo tool with invalid arguments or an unknown name ([#7183](https://github.com/getpaseo/paseo/pull/7183))
- Fixed rewinding a Claude conversation failing with "Session not found" when the provider sets `CLAUDE_CONFIG_DIR` ([#6325](https://github.com/getpaseo/paseo/pull/6325))
- Fixed changing a running Claude agent's thinking level and then its mode killing its running command ([#7179](https://github.com/getpaseo/paseo/pull/7179))
- Fixed Claude models that need a recent Claude Code being hidden when the provider command is a wrapper script ([#7209](https://github.com/getpaseo/paseo/pull/7209) by [@SulthanZahran1](https://github.com/SulthanZahran1))
- Fixed background Claude subagent cards staying empty while the subagent works, including after the parent finishes ([#6242](https://github.com/getpaseo/paseo/pull/6242), [#7266](https://github.com/getpaseo/paseo/pull/7266))
- Fixed Copilot staying in Plan mode and refusing edits after you select Allow All ([#7234](https://github.com/getpaseo/paseo/pull/7234))
- Fixed imported Claude Code sessions taking their first prompt as the name instead of their `/rename` title ([#6930](https://github.com/getpaseo/paseo/pull/6930) by [@platanus-kr](https://github.com/platanus-kr))
- Fixed a wrongly shaped answer to a Claude question reporting success and discarding the question ([#6936](https://github.com/getpaseo/paseo/pull/6936) by [@thomasvan](https://github.com/thomasvan))
- Fixed Cursor agents showing no plan usage in their context details ([#6353](https://github.com/getpaseo/paseo/pull/6353) by [@gengjiawen](https://github.com/gengjiawen))
- Fixed the Claude context meter counting only output tokens when a proxy reports input usage at the end of the response ([#6703](https://github.com/getpaseo/paseo/pull/6703) by [@kywoo26](https://github.com/kywoo26))
- Fixed the Claude context meter showing a 1M maximum after switching back to a 200k model ([#6814](https://github.com/getpaseo/paseo/pull/6814))
- Fixed the context meter staying empty during the first turn on custom Claude `[1m]` models ([#6767](https://github.com/getpaseo/paseo/pull/6767))
- Fixed a schedule never running again after one of its runs could not be recorded ([#6334](https://github.com/getpaseo/paseo/pull/6334))
- Fixed schedules sharing a cron minute running a slot twice and skipping the next occurrence ([#6532](https://github.com/getpaseo/paseo/pull/6532) by [@keithpk](https://github.com/keithpk))
- Fixed Committed showing no changes for worktrees created from an existing branch ([#6462](https://github.com/getpaseo/paseo/pull/6462) by [@cr-2takumax](https://github.com/cr-2takumax))
- Fixed Discard and commit diffs in Changes for workspaces opened at a repository subdirectory ([#6777](https://github.com/getpaseo/paseo/pull/6777), [#6801](https://github.com/getpaseo/paseo/pull/6801), [#6882](https://github.com/getpaseo/paseo/pull/6882) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed renamed and edited files showing every line as added in Changes ([#6559](https://github.com/getpaseo/paseo/pull/6559))
- Fixed renamed files opened from a commit showing as new files ([#6895](https://github.com/getpaseo/paseo/pull/6895))
- Fixed Changes showing no diff for filenames containing quotes, backslashes, or tabs ([#6583](https://github.com/getpaseo/paseo/pull/6583) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed Changes dropping removed lines that start with `--`, such as SQL comments ([#6569](https://github.com/getpaseo/paseo/pull/6569) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed the Diff tab staying on a spinner after the first edit in a clean workspace ([#6745](https://github.com/getpaseo/paseo/pull/6745))
- Fixed worktree creation failing after running `git init` in a project added before Git ([#6785](https://github.com/getpaseo/paseo/pull/6785))
- Fixed new worktrees not opening the terminals configured in `paseo.json` after setup ([#6999](https://github.com/getpaseo/paseo/pull/6999) by [@davidyang](https://github.com/davidyang))
- Fixed a service newly added to `paseo.json` failing to start until the daemon restarted ([#6542](https://github.com/getpaseo/paseo/pull/6542))
- Fixed workspace service URLs returning 502 when the service listens only on IPv6 localhost ([#6753](https://github.com/getpaseo/paseo/pull/6753) by [@marcelocastrobarbosa](https://github.com/marcelocastrobarbosa))
- Fixed terminals that could not be closed when their command was missing or exited immediately ([#6792](https://github.com/getpaseo/paseo/pull/6792) by [@KiraPC](https://github.com/KiraPC))
- Fixed MCP terminal key commands typing arrow and modifier key names instead of sending the keys ([#7343](https://github.com/getpaseo/paseo/pull/7343) by [@Aling33](https://github.com/Aling33))
- Fixed CJK text gaining spaces between characters after returning to a workspace in the native terminal ([#6452](https://github.com/getpaseo/paseo/pull/6452) by [@jasonhnd](https://github.com/jasonhnd), [@liujin0506](https://github.com/liujin0506), [@seob717](https://github.com/seob717))
- Fixed copying Korean text from the terminal on iOS and Android adding spaces between characters or dropping the first one ([#7254](https://github.com/getpaseo/paseo/pull/7254), [#7260](https://github.com/getpaseo/paseo/pull/7260) by [@helloimdevman](https://github.com/helloimdevman))
- Fixed long-pressing a Korean word in the terminal on iOS and Android selecting only one character instead of the whole word ([#7353](https://github.com/getpaseo/paseo/pull/7353))
- Fixed the self-hosted web app failing to connect through a reverse proxy on port 80 or 443 ([#6638](https://github.com/getpaseo/paseo/pull/6638) by [@kiawin](https://github.com/kiawin))
- Fixed the Hub connection never reconnecting after a silent network failure ([#7315](https://github.com/getpaseo/paseo/pull/7315))
- Fixed remote connections failing on slow networks when another resolved address is unreachable ([#7336](https://github.com/getpaseo/paseo/pull/7336))
- Fixed assistant file links with spaces or non-ASCII characters failing with ENOENT ([#6520](https://github.com/getpaseo/paseo/pull/6520) by [@apple-ouyang](https://github.com/apple-ouyang), [@sunshinehomeyu-blip](https://github.com/sunshinehomeyu-blip))
- Fixed local images in agent replies failing to load when their path contains spaces or non-ASCII characters ([#6877](https://github.com/getpaseo/paseo/pull/6877))
- Fixed Markdown file previews not showing images referenced by relative paths ([#6750](https://github.com/getpaseo/paseo/pull/6750) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed folder links in chats and Markdown previews opening an error tab or doing nothing; they now open Files with the folder's contents visible ([#7205](https://github.com/getpaseo/paseo/pull/7205), [#7210](https://github.com/getpaseo/paseo/pull/7210), [#7229](https://github.com/getpaseo/paseo/pull/7229))
- Fixed Markdown links to files such as `[Capture](capture.png)` doing nothing for some file types ([#7233](https://github.com/getpaseo/paseo/pull/7233))
- Fixed iOS sidebar rows staying highlighted and swallowing the next tap after a brief hold ([#7159](https://github.com/getpaseo/paseo/pull/7159) by [@kassamkhoja](https://github.com/kassamkhoja))
- Fixed Android chats scrolling when you long-press to select text ([#7131](https://github.com/getpaseo/paseo/pull/7131) by [@RRD-dev](https://github.com/RRD-dev), [@luoph](https://github.com/luoph))
- Fixed sidebar rows, footer buttons, and Settings items showing no feedback when tapped on touch devices ([#7150](https://github.com/getpaseo/paseo/pull/7150))
- Fixed home screen actions being cut off on short phone screens ([#7167](https://github.com/getpaseo/paseo/pull/7167))
- Fixed Android dictation stopping with "Dictation was interrupted by another audio source" when another app plays audio ([#7200](https://github.com/getpaseo/paseo/pull/7200))
- Fixed Page Up and Page Down not scrolling the chat after clicking a message or closing Find ([#7033](https://github.com/getpaseo/paseo/pull/7033), [#7263](https://github.com/getpaseo/paseo/pull/7263) by [@panta82](https://github.com/panta82))
- Fixed Add Project keyboard selection moving to directories scrolled out of view ([#7081](https://github.com/getpaseo/paseo/pull/7081) by [@superheher](https://github.com/superheher))
- Fixed Enter replacing an email address in the composer with a file mention ([#6471](https://github.com/getpaseo/paseo/pull/6471) by [@jasonhnd](https://github.com/jasonhnd))
- Fixed letter shortcuts not running with non-Latin keyboard layouts such as Russian ([#6755](https://github.com/getpaseo/paseo/pull/6755))
- Fixed shortcut recording saving the QWERTY key instead of the typed letter on layouts such as Dvorak ([#6652](https://github.com/getpaseo/paseo/pull/6652))
- Fixed rebinding Jump to tab or Jump to workspace keeping only the pressed number instead of 1–9; record existing overrides again ([#7065](https://github.com/getpaseo/paseo/pull/7065) by [@dbunk903](https://github.com/dbunk903))
- Fixed Previous and Next workspace shortcuts stopping at workspace 9 ([#6586](https://github.com/getpaseo/paseo/pull/6586) by [@IEatCodeDaily](https://github.com/IEatCodeDaily))
- Fixed unreadable Android status bar icons in the Light theme and after the system theme changes ([#6707](https://github.com/getpaseo/paseo/pull/6707) by [@terayang](https://github.com/terayang))
- Fixed the pairing QR code getting clipped on iOS and Android ([#6758](https://github.com/getpaseo/paseo/pull/6758) by [@fdkevin0](https://github.com/fdkevin0))
- Fixed a `write EPIPE` error dialog on Linux desktop when the launcher stops reading console output ([#6639](https://github.com/getpaseo/paseo/pull/6639))
- Fixed `paseo permit allow` and `deny` reporting success over SSH while the request stayed pending ([#6607](https://github.com/getpaseo/paseo/pull/6607) by [@budivoogt](https://github.com/budivoogt))
- Fixed files and folders whose names start with two dots, like `..notes.txt`, being hidden and rejected ([#6604](https://github.com/getpaseo/paseo/pull/6604), [#6720](https://github.com/getpaseo/paseo/pull/6720) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed Markdown previews dropping table rows after a `<` that isn't HTML, such as `List<Item>` ([#6370](https://github.com/getpaseo/paseo/pull/6370) by [@gengjiawen](https://github.com/gengjiawen))
- Fixed a literal heading tag appearing when an HTML heading contains a linked image ([#6650](https://github.com/getpaseo/paseo/pull/6650))
- Fixed Astro diffs with an empty `{}` expression failing to render ([#6763](https://github.com/getpaseo/paseo/pull/6763))
- Fixed slash command argument hints missing from autocomplete for ACP providers ([#6920](https://github.com/getpaseo/paseo/pull/6920) by [@bwestlund17](https://github.com/bwestlund17))
- Fixed terminal profiles configured with the `agy` icon showing a generic bot instead of the Antigravity icon ([#6938](https://github.com/getpaseo/paseo/pull/6938) by [@noahg9](https://github.com/noahg9))
- Fixed the Pi thinking level not updating when a Pi extension changes it ([#6741](https://github.com/getpaseo/paseo/pull/6741))
- Fixed Pi subagents from `@tintinweb/pi-subagents` staying running after their turn limit ([#6594](https://github.com/getpaseo/paseo/pull/6594) by [@Chen-DaYi](https://github.com/Chen-DaYi))
- Fixed manual `/compact` on OMP agents showing no progress and leaving the context meter stale ([#6106](https://github.com/getpaseo/paseo/pull/6106))
- Fixed follow-ups to idle OMP agents staying queued instead of starting the agent ([#7169](https://github.com/getpaseo/paseo/pull/7169) by [@nhthung](https://github.com/nhthung))
- Fixed voice mode TTS rejecting model and voice names from OpenAI-compatible servers ([#6060](https://github.com/getpaseo/paseo/pull/6060) by [@khimaros](https://github.com/khimaros))
- Fixed the xhigh thinking option showing "Extra high" instead of its configured label ([#6005](https://github.com/getpaseo/paseo/pull/6005) by [@EliorFureraj](https://github.com/EliorFureraj))
- Fixed the Remove button going off screen for long custom model names in provider settings ([#6507](https://github.com/getpaseo/paseo/pull/6507))
- Fixed the starting-ref picker not finding GitLab merge requests and issues by number ([#6525](https://github.com/getpaseo/paseo/pull/6525))
- Fixed the starting-ref picker hiding change requests that match only in their description ([#6558](https://github.com/getpaseo/paseo/pull/6558))
- Fixed @-mentions not finding plan files under `.cursor/plans` ([#6641](https://github.com/getpaseo/paseo/pull/6641) by [@chyendongnhanh338](https://github.com/chyendongnhanh338))
- Fixed Paseo replacing a symlinked `config.json` with a regular file when saving settings ([#6023](https://github.com/getpaseo/paseo/pull/6023))
- Fixed the published config schema rejecting valid settings such as `agentProfiles` and `plugins` ([#6621](https://github.com/getpaseo/paseo/pull/6621) by [@ragokan](https://github.com/ragokan))
- Fixed duplicating a folder turning its relative symlinks into absolute links to the original ([#6771](https://github.com/getpaseo/paseo/pull/6771) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed renaming an untracked file like `[id].tsx` failing when a tracked file matches it as a pattern ([#6573](https://github.com/getpaseo/paseo/pull/6573) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed saving workspace files with long names failing with `ENAMETOOLONG` ([#6658](https://github.com/getpaseo/paseo/pull/6658) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed worktree creation and Changes failing for projects whose folder name ends in a space ([#6686](https://github.com/getpaseo/paseo/pull/6686))
- Fixed merging a worktree when the base branch's worktree path contains a newline or ends in a space ([#6668](https://github.com/getpaseo/paseo/pull/6668) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed `paseo agent ls` listing only the first 200 agents ([#6033](https://github.com/getpaseo/paseo/pull/6033) by [@hteo1337](https://github.com/hteo1337))
- Fixed `paseo worktree ls` and `paseo worktree archive` failing with "cwd or repoRoot is required" ([#6467](https://github.com/getpaseo/paseo/pull/6467) by [@jasonhnd](https://github.com/jasonhnd))
- Fixed `paseo worktree ls` listing an archived worktree for up to 15 seconds ([#6545](https://github.com/getpaseo/paseo/pull/6545) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed `paseo logs --since` printing activity from before the requested timestamp ([#6514](https://github.com/getpaseo/paseo/pull/6514) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed `paseo logs --follow` splitting words across lines as text streams in ([#6528](https://github.com/getpaseo/paseo/pull/6528) by [@fiorelorenzo](https://github.com/fiorelorenzo))
- Fixed `paseo logs` printing reasoning after the reply that followed it ([#6546](https://github.com/getpaseo/paseo/pull/6546))
- Fixed the daemon keeping files open after a canceled HTTP download ([#6567](https://github.com/getpaseo/paseo/pull/6567) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed Linux desktop windows showing a generic icon instead of the Paseo icon ([#6645](https://github.com/getpaseo/paseo/pull/6645) by [@whme](https://github.com/whme), [@panta82](https://github.com/panta82))
- Fixed Google Play listing Android devices without a camera as incompatible ([#6339](https://github.com/getpaseo/paseo/pull/6339))
- Fixed `nix build .#desktop` running out of memory on Macs with less than 15 GB of RAM ([#6537](https://github.com/getpaseo/paseo/pull/6537) by [@truelecter](https://github.com/truelecter))
- Fixed usage providers changing places after Refresh all ([#6947](https://github.com/getpaseo/paseo/pull/6947) by [@sleroq](https://github.com/sleroq))
- Fixed usage cards losing their last values and showing "Updated" when a refresh fails ([#7246](https://github.com/getpaseo/paseo/pull/7246))
- Fixed Usage merging distinct Cursor accounts into one card ([#7344](https://github.com/getpaseo/paseo/pull/7344))
- Fixed the OpenCode Go usage icon being nearly invisible on dark themes ([#6362](https://github.com/getpaseo/paseo/pull/6362) by [@az33zy](https://github.com/az33zy))
- Fixed generic icons for Devin, Hermes, Kiro, and Antigravity in provider lists ([#7330](https://github.com/getpaseo/paseo/pull/7330) by [@OMEG-Lu](https://github.com/OMEG-Lu), [@kevenhu001-cyber](https://github.com/kevenhu001-cyber))
- Fixed sidebar setup buttons overflowing the card with long translated labels ([#7312](https://github.com/getpaseo/paseo/pull/7312) by [@gentslava](https://github.com/gentslava))

## 0.11.4 - 2026-10-15

[Hoplite](https://hoplite.sh) joins Paseo as our first sponsor through the company sponsorship program. Hoplite builds cloud coding agents that turn tasks from GitHub, Linear, Slack and more into pull requests. Thank you to the Hoplite team for supporting Paseo.

### Fixed

- Fixed Hoplite showing an error in Settings → Providers instead of discovering models in workspaces linked to a Hoplite project

## 0.11.3 - 2026-10-15

### Added

- Added Hoplite as an opt-in provider in the ACP provider catalog ([#6953](https://github.com/getpaseo/paseo/pull/6953) by [@odinglyn0](https://github.com/odinglyn0))
- Added search to the Add provider catalog ([#6953](https://github.com/getpaseo/paseo/pull/6953), [#7030](https://github.com/getpaseo/paseo/pull/7030))

### Changed

- Changed Add provider failures to show as a toast ([#7030](https://github.com/getpaseo/paseo/pull/7030))

### Fixed

- Fixed Remove being offered for plugin providers such as Antigravity and Muse Code ([#6568](https://github.com/getpaseo/paseo/pull/6568) by [@Ctrl-Creeper](https://github.com/Ctrl-Creeper))

## 0.11.2 - 2026-10-09

### Fixed

- Fixed intermittent text clipping in iOS chats and Markdown previews ([#6445](https://github.com/getpaseo/paseo/pull/6445))

## 0.11.1 - 2026-10-07

### Added

- Added Claude Haiku 5.5 for Claude Code 2.1.293 and newer ([#6332](https://github.com/getpaseo/paseo/pull/6332))

### Fixed

- Fixed Claude tool calls that run longer than 30 seconds, such as WebFetch or MCP tools, showing up as subagents ([#6308](https://github.com/getpaseo/paseo/pull/6308))
- Fixed subagents that finish while the app is disconnected staying "working" until one is opened ([#6316](https://github.com/getpaseo/paseo/pull/6316))
- Fixed a Claude agent's history showing "No activity to display" after a daemon restart when its transcript is in another project folder, such as after moving the daemon or running Windows Claude Code from WSL ([#6301](https://github.com/getpaseo/paseo/pull/6301))

## 0.11.0 - 2026-10-07

Paseo 0.11 adds support for the [plugin registry](https://paseo.sh/plugins). Browse community plugins there, install one with `paseo plugin add owner/slug`, or [submit your own](https://paseo.sh/docs/plugins/publishing#plugin-registry).

**Before upgrading:** `paseo plugin add owner/repo` now installs from the registry, so use `github:owner/repo` to install straight from GitHub and `./path` for a local directory.

### Added

- Added Muse Code as a provider, with model, approval mode, and reasoning effort controls ([#5719](https://github.com/getpaseo/paseo/pull/5719), [#5775](https://github.com/getpaseo/paseo/pull/5775) by [@millerben95](https://github.com/millerben95))
- Added Antigravity as a provider that drives the installed `agy` CLI, always in Full access ([#5714](https://github.com/getpaseo/paseo/pull/5714), [#5795](https://github.com/getpaseo/paseo/pull/5795))
- Added Usage, opened from the sidebar footer as a dialog on desktop and a sheet on mobile, showing each subscription account's quota windows with Refresh ([#5465](https://github.com/getpaseo/paseo/pull/5465), [#5685](https://github.com/getpaseo/paseo/pull/5685), [#5786](https://github.com/getpaseo/paseo/pull/5786), [#5805](https://github.com/getpaseo/paseo/pull/5805), [#5921](https://github.com/getpaseo/paseo/pull/5921), [#6216](https://github.com/getpaseo/paseo/pull/6216))
- Added an opt-in Usage summary to the sidebar footer that shows the windows you pin ([#5903](https://github.com/getpaseo/paseo/pull/5903), [#5975](https://github.com/getpaseo/paseo/pull/5975), [#6089](https://github.com/getpaseo/paseo/pull/6089))
- Added Usage discovery of ChatGPT logins from Codex CLI, OpenCode, Pi, and OMP ([#5844](https://github.com/getpaseo/paseo/pull/5844))
- Added Usage discovery of Claude logins from the Claude Code credential file, the macOS keychain, Pi, and OMP ([#5844](https://github.com/getpaseo/paseo/pull/5844))
- Added OpenCode Go to Usage ([#5465](https://github.com/getpaseo/paseo/pull/5465))
- Added the reason a Usage card is unavailable, such as an expired login with the command that refreshes it, listing each login's error when none works ([#5876](https://github.com/getpaseo/paseo/pull/5876), [#6156](https://github.com/getpaseo/paseo/pull/6156))
- Added mid-turn steering to OMP agents ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@n24q02m](https://github.com/n24q02m))
- Added Fast mode and an Auto thinking level to OMP ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@n24q02m](https://github.com/n24q02m), [@abhi-wan-kenobi](https://github.com/abhi-wan-kenobi))
- Added MCP servers to OMP schedules and Hub runs ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@omercnet](https://github.com/omercnet))
- Added a Content width setting for the maximum width of chat and Markdown files on wide screens ([#5680](https://github.com/getpaseo/paseo/pull/5680))
- Added syntax highlighting for Vue files ([#6205](https://github.com/getpaseo/paseo/pull/6205) by [@Davnn1](https://github.com/Davnn1))
- Added `agents.providers.<id>.options` in `config.json` as default options for every provider, with per-agent overrides ([#5780](https://github.com/getpaseo/paseo/pull/5780))
- Added the terminal key bar and Paste to terminal panes on iPad and Android tablets ([#5712](https://github.com/getpaseo/paseo/pull/5712) by [@lardissone](https://github.com/lardissone))

### Plugins

- Changed `paseo plugin add owner/slug` to install the reviewed plugin from the plugin registry, so local directories need a path such as `./slug` and direct GitHub installs need `github:owner/repo` ([#6224](https://github.com/getpaseo/paseo/pull/6224))
- Added [screens and sidebar header and footer items](https://paseo.sh/docs/plugins/reference#screens-and-sidebar-items) to the plugin SDK ([#5685](https://github.com/getpaseo/paseo/pull/5685))
- Added usage sources to the plugin SDK ([#5465](https://github.com/getpaseo/paseo/pull/5465), [#5876](https://github.com/getpaseo/paseo/pull/5876))
- Added `spawnProcess()`, `execCommand()`, and `terminateProcess()` to the plugin SDK for launching CLIs, including Windows `.cmd` and `.bat` scripts ([#6151](https://github.com/getpaseo/paseo/pull/6151))
- Added `client.playAudio()` to the plugin SDK for playing audio on every client ([#5976](https://github.com/getpaseo/paseo/pull/5976))
- Added an `agent.closed` plugin lifecycle event ([#5971](https://github.com/getpaseo/paseo/pull/5971) by [@ilteoood](https://github.com/ilteoood))
- Added command and environment overrides and availability diagnostics for plugin providers ([#5707](https://github.com/getpaseo/paseo/pull/5707))
- Added a display name, icon, screenshots, and videos to the plugin manifest ([#6263](https://github.com/getpaseo/paseo/pull/6263))
- Added an `OVERVIEW.md` template to `paseo plugin init` for plugin registry listings ([#6226](https://github.com/getpaseo/paseo/pull/6226))

### Changed

- Changed the context window details to show usage for the account the agent runs under, including custom `CLAUDE_CONFIG_DIR` and `CODEX_HOME` homes ([#5465](https://github.com/getpaseo/paseo/pull/5465))
- Changed the context window details on desktop to a hover card with Refresh ([#5975](https://github.com/getpaseo/paseo/pull/5975), [#6185](https://github.com/getpaseo/paseo/pull/6185))
- Changed the context window meter to show before an agent's first turn ([#6089](https://github.com/getpaseo/paseo/pull/6089))
- Changed Codex Fast to a Speed menu listing the Normal, Fast, and Ultrafast speeds each model offers, shown as a lightning bolt on desktop that turns yellow while Fast or Ultrafast is selected ([#5708](https://github.com/getpaseo/paseo/pull/5708), [#6152](https://github.com/getpaseo/paseo/pull/6152) by [@Nurshot](https://github.com/Nurshot))
- Changed Explorer tabs to work like workspace tabs, with a + menu, drag and drop, and Close for Files and Changes ([#5942](https://github.com/getpaseo/paseo/pull/5942))
- Changed Pi and OMP extension context to show as expandable tool rows instead of assistant text, and to hide Pi messages marked hidden ([#6090](https://github.com/getpaseo/paseo/pull/6090))
- Moved Import session from the sidebar footer to the New workspace screen ([#5805](https://github.com/getpaseo/paseo/pull/5805))
- Changed the sidebar workspace row to show last activity by default on new installs ([#6087](https://github.com/getpaseo/paseo/pull/6087))
- Changed compact sidebar footer buttons to 44×44 tap targets ([#6044](https://github.com/getpaseo/paseo/pull/6044))
- Changed new workspaces branched from `origin/main` or another remote branch to fetch that branch first ([#5788](https://github.com/getpaseo/paseo/pull/5788) by [@odoo-mvds](https://github.com/odoo-mvds))
- Changed Paseo's internal Claude agents for branch names, commit messages, and PR text to run with Claude hooks disabled ([#5750](https://github.com/getpaseo/paseo/pull/5750))
- Changed OMP approval mode changes to apply on the next idle relaunch, and to be refused during a turn ([#5550](https://github.com/getpaseo/paseo/pull/5550))
- Changed relative timestamps in agent, schedule, and Import session rows to keep advancing while on screen ([#5340](https://github.com/getpaseo/paseo/pull/5340))

### Fixed

- Fixed Claude agents never showing Thought rows on Claude Opus 4.7 and later ([#4355](https://github.com/getpaseo/paseo/pull/4355) by [@ThePharmer](https://github.com/ThePharmer))
- Fixed a Claude agent showing as running while only its background helpers worked, and a send or Stop killing those helpers ([#6295](https://github.com/getpaseo/paseo/pull/6295) by [@IsakPersson](https://github.com/IsakPersson))
- Fixed a Claude agent in Auto mode failing to switch modes when Claude Code uses Bedrock or Vertex ([#6272](https://github.com/getpaseo/paseo/pull/6272))
- Fixed a Claude subagent's auto-mode report showing as a raw SubagentHandback tool card instead of markdown ([#6248](https://github.com/getpaseo/paseo/pull/6248))
- Fixed background Claude subagent cards showing as a bare "Task" that stayed running, as "Agent" after a daemon restart, or unlabeled when two launch together ([#6067](https://github.com/getpaseo/paseo/pull/6067), [#6100](https://github.com/getpaseo/paseo/pull/6100), [#6268](https://github.com/getpaseo/paseo/pull/6268))
- Fixed Claude Code terminals not showing as needing input when Claude is idle ([#6022](https://github.com/getpaseo/paseo/pull/6022))
- Fixed Claude usage calling a rate-limited login again before its retry time ([#6089](https://github.com/getpaseo/paseo/pull/6089))
- Fixed a Claude agent that entered plan mode on its own still showing and storing its previous mode ([#6074](https://github.com/getpaseo/paseo/pull/6074))
- Fixed a resumed agent returning to its creation-time mode after its mode was changed in the session ([#5140](https://github.com/getpaseo/paseo/pull/5140) by [@ThePlenkov](https://github.com/ThePlenkov))
- Fixed ACP plugin providers failing to launch a `.cmd` or `.bat` CLI on Windows ([#6151](https://github.com/getpaseo/paseo/pull/6151))
- Fixed ACP agents running on their default model when the configured model is one the agent does not advertise ([#6273](https://github.com/getpaseo/paseo/pull/6273))
- Fixed archiving an ACP agent leaving its provider running when the provider never answers close ([#6213](https://github.com/getpaseo/paseo/pull/6213) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed an archived ACP agent showing an empty chat after its worktree was removed ([#6228](https://github.com/getpaseo/paseo/pull/6228))
- Fixed ACP agents rejecting every following message after a turn failed with a permission request open ([#6045](https://github.com/getpaseo/paseo/pull/6045))
- Fixed the context window meter never appearing for ACP agents that report context usage ([#4848](https://github.com/getpaseo/paseo/pull/4848) by [@apple-ouyang](https://github.com/apple-ouyang))
- Fixed schedule runs and workspace metadata recording `[object Object]` when an ACP agent rejects a session setting ([#5765](https://github.com/getpaseo/paseo/pull/5765))
- Fixed OMP agents staying bound to a dead `omp` process after it crashed ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@viet-initx](https://github.com/viet-initx))
- Fixed OMP multi-select questions showing radio buttons and asking once per choice ([#5550](https://github.com/getpaseo/paseo/pull/5550))
- Fixed `/compact` on OMP reporting a failure after 60s while OMP kept compacting ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@Kh05ifr4nD](https://github.com/Kh05ifr4nD))
- Fixed `paseo import --provider omp` starting the agent on the default model instead of the session's ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@alloevil](https://github.com/alloevil))
- Fixed OMP-injected rows showing a `[custom_message]` prefix after a reload ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@jegork](https://github.com/jegork))
- Fixed OMP tool rows showing raw objects or generic labels for failed tools, Task, Wait, web search, and fetch ([#5550](https://github.com/getpaseo/paseo/pull/5550))
- Fixed results of OMP `xd://` writes disappearing from the timeline ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@kasrakhosravi](https://github.com/kasrakhosravi))
- Fixed the composer showing the stale model after an OMP model fallback ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@gray-graff](https://github.com/gray-graff))
- Fixed opening an archived OMP agent starting an `omp` process that stayed running ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@thomasvan](https://github.com/thomasvan))
- Fixed an OMP turn staying running forever when the run contains a message Paseo does not show, such as an OMP rule reminder ([#6112](https://github.com/getpaseo/paseo/pull/6112))
- Fixed a prompt OMP rejects, such as for a missing API key, ending as a completed turn with no error ([#6110](https://github.com/getpaseo/paseo/pull/6110), [#6115](https://github.com/getpaseo/paseo/pull/6115))
- Fixed reopened OMP chats showing "Custom message" rows for compactions and other entries OMP writes on its own ([#6198](https://github.com/getpaseo/paseo/pull/6198), [#6215](https://github.com/getpaseo/paseo/pull/6215))
- Fixed Pi and OMP sessions whose model was removed failing to import or reopen ([#6061](https://github.com/getpaseo/paseo/pull/6061))
- Fixed Pi agents on Pi 0.99 starting without Paseo's MCP servers when `pi-mcp-adapter` is not installed ([#5762](https://github.com/getpaseo/paseo/pull/5762) by [@ArietidsZ](https://github.com/ArietidsZ))
- Fixed a running Pi subagent showing an empty transcript until it finished ([#5755](https://github.com/getpaseo/paseo/pull/5755))
- Fixed a grouped Tintinweb pi-subagents completion marking only its first agent completed and leaving the rest on working ([#5826](https://github.com/getpaseo/paseo/pull/5826))
- Fixed OpenCode `ask` rules for `paseo_*` tools running the tool without a prompt ([#5801](https://github.com/getpaseo/paseo/pull/5801) by [@ymarcus93](https://github.com/ymarcus93))
- Fixed the first OpenCode prompt waiting for the event stream timeout when the OpenCode server was slow to become ready ([#5873](https://github.com/getpaseo/paseo/pull/5873) by [@axsuul](https://github.com/axsuul))
- Fixed OpenCode v2 agents staying running after a question is dismissed or a tool permission is denied ([#6177](https://github.com/getpaseo/paseo/pull/6177), [#6188](https://github.com/getpaseo/paseo/pull/6188))
- Fixed the Nix packages failing to start the daemon and to open terminals ([#5523](https://github.com/getpaseo/paseo/pull/5523) by [@wongcallum](https://github.com/wongcallum))
- Fixed OpenCode v2 agents failing to start on the Nix packages ([#5988](https://github.com/getpaseo/paseo/pull/5988))
- Fixed each Paseo skill appearing twice in Codex's skill list ([#5827](https://github.com/getpaseo/paseo/pull/5827) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed a failed Codex image generation leaving no row in the chat ([#5810](https://github.com/getpaseo/paseo/pull/5810) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed a denied Codex command or file edit keeping a running spinner after the turn ended ([#5717](https://github.com/getpaseo/paseo/pull/5717) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed rewinding a legacy Codex chat failing with `unknown variant thread/rollback` on Codex 0.156 and newer ([#5711](https://github.com/getpaseo/paseo/pull/5711) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed Codex custom prompt arguments containing `$` sequences reaching Codex altered ([#5669](https://github.com/getpaseo/paseo/pull/5669) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed Codex structured output failing when the schema has a field named `properties` ([#5684](https://github.com/getpaseo/paseo/pull/5684))
- Fixed a Codex agent created without a thinking option losing its default effort after a daemon restart ([#5686](https://github.com/getpaseo/paseo/pull/5686))
- Fixed only one permission showing when Codex asks to approve two commands from one item ([#5758](https://github.com/getpaseo/paseo/pull/5758))
- Fixed Codex terminal rows reading only "Terminal" without the command on current Codex ([#5774](https://github.com/getpaseo/paseo/pull/5774))
- Fixed the composer showing the catalog default thinking level instead of the one the agent runs on ([#5804](https://github.com/getpaseo/paseo/pull/5804))
- Fixed the composer showing another model's label when the agent's model is missing from the loaded catalog ([#5796](https://github.com/getpaseo/paseo/pull/5796))
- Fixed the chat jumping back by several screens when scrolling up through older history on web and desktop ([#5945](https://github.com/getpaseo/paseo/pull/5945), [#5970](https://github.com/getpaseo/paseo/pull/5970), [#6172](https://github.com/getpaseo/paseo/pull/6172))
- Fixed images in chat shifting the text below them when they finish loading ([#5970](https://github.com/getpaseo/paseo/pull/5970))
- Fixed copying all the code in a chat code block sometimes including its ``` fence lines ([#6138](https://github.com/getpaseo/paseo/pull/6138))
- Fixed copying across a code block nested in a numbered list item renumbering the next item ([#6158](https://github.com/getpaseo/paseo/pull/6158))
- Fixed copying a chat selection across an image losing its alt text and source, or including the image when the selection started below it ([#6181](https://github.com/getpaseo/paseo/pull/6181), [#6195](https://github.com/getpaseo/paseo/pull/6195))
- Fixed relative `path:line` file links in chat opening at the first line referenced for that file ([#5653](https://github.com/getpaseo/paseo/pull/5653) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed PR comments with linked pictures showing raw HTML tags and losing the image link ([#5968](https://github.com/getpaseo/paseo/pull/5968))
- Fixed text typed by the browser tool appearing in your message box instead of the browser tab ([#6207](https://github.com/getpaseo/paseo/pull/6207))
- Fixed Astro expressions losing their colors after a nested template string ([#6219](https://github.com/getpaseo/paseo/pull/6219))
- Fixed downloading files whose names contain non-ASCII characters ([#6278](https://github.com/getpaseo/paseo/pull/6278), [#6281](https://github.com/getpaseo/paseo/pull/6281) by [@dillonzq](https://github.com/dillonzq), [@jasonhnd](https://github.com/jasonhnd))
- Fixed the PR panel, sidebar workspace status, and "Worked for" line showing English in other app languages ([#6196](https://github.com/getpaseo/paseo/pull/6196), [#6208](https://github.com/getpaseo/paseo/pull/6208), [#6225](https://github.com/getpaseo/paseo/pull/6225) by [@dillonzq](https://github.com/dillonzq))
- Fixed French translations that read as word-for-word machine translation ([#6004](https://github.com/getpaseo/paseo/pull/6004) by [@fxlelouarn](https://github.com/fxlelouarn))
- Fixed the desktop window not dragging from the workspace header after scrolling a long chat ([#5233](https://github.com/getpaseo/paseo/pull/5233) by [@Zhou-Ruichen](https://github.com/Zhou-Ruichen))
- Fixed opening an agent on a touch screen in the desktop layout raising the on-screen keyboard ([#5477](https://github.com/getpaseo/paseo/pull/5477) by [@dinhphieu](https://github.com/dinhphieu))
- Fixed Option+arrow, Cmd+arrow, and Cmd+Backspace line editing in the macOS terminal ([#3339](https://github.com/getpaseo/paseo/pull/3339) by [@gpambrozio](https://github.com/gpambrozio))
- Fixed the daemon freezing when an Add Project directory search reached a folder whose read never returns ([#6029](https://github.com/getpaseo/paseo/pull/6029), [#6041](https://github.com/getpaseo/paseo/pull/6041) by [@lardissone](https://github.com/lardissone))
- Fixed a new worktree workspace being archived when its `paseo.json` cannot be parsed ([#6036](https://github.com/getpaseo/paseo/pull/6036) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed workspace script status not updating in other connected clients ([#6007](https://github.com/getpaseo/paseo/pull/6007) by [@swbiggart](https://github.com/swbiggart))
- Fixed agents and terminals inheriting the voice library path, which truncated Git Bash's PATH on Windows ([#5987](https://github.com/getpaseo/paseo/pull/5987) by [@hanh9898](https://github.com/hanh9898))
- Fixed dictation failing until the model was deleted by hand when the daemon stopped while extracting a local speech model ([#6210](https://github.com/getpaseo/paseo/pull/6210) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed macOS hosts showing as `UNKNOWN` when the network supplies no hostname ([#5922](https://github.com/getpaseo/paseo/pull/5922))
- Fixed `paseo daemon status` reporting a daemon in a Linux VM as stopped after the host wakes from sleep ([#6279](https://github.com/getpaseo/paseo/pull/6279))
- Fixed relay reconnects being ignored after a relay connection stalled before its handshake ([#5648](https://github.com/getpaseo/paseo/pull/5648) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed `paseo daemon run` exiting with "Daemon failed to start" when the program that launched it stops reading its output ([#6117](https://github.com/getpaseo/paseo/pull/6117))
- Fixed CLI commands crashing with `EPIPE`, and the Windows desktop app showing an error dialog, when their output stops being read ([#6097](https://github.com/getpaseo/paseo/pull/6097))
- Fixed daemon self-update on a linked global install giving the wrong reason for refusing ([#6095](https://github.com/getpaseo/paseo/pull/6095))
- Fixed daemon self-update failing for an npm install under a prefix other than npm's global prefix ([#5649](https://github.com/getpaseo/paseo/pull/5649) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed opening an archived agent whose worktree was removed showing "Workspace unavailable" when the workspace had no recorded branch ([#5694](https://github.com/getpaseo/paseo/pull/5694))
- Fixed a failed send to an archived agent whose directory was removed taking it out of History ([#6255](https://github.com/getpaseo/paseo/pull/6255))
- Fixed a host's version staying stale on the host page after its daemon restarts ([#5351](https://github.com/getpaseo/paseo/pull/5351) by [@bashrusakh](https://github.com/bashrusakh))
- Fixed Remote SSH hosts failing to connect to a password-protected daemon, with a new Daemon password field ([#6081](https://github.com/getpaseo/paseo/pull/6081) by [@royenheart](https://github.com/royenheart))
- Fixed removing a host during its first connection attempt not stopping the connection ([#5722](https://github.com/getpaseo/paseo/pull/5722))
- Fixed a file upload started while reconnecting failing with `Connection changed during file upload` ([#5585](https://github.com/getpaseo/paseo/pull/5585))
- Fixed the centered New workspace form collapsing and overlapping when the keyboard opens on tablets ([#6093](https://github.com/getpaseo/paseo/pull/6093) by [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed the Android sidebar jumping back to the top when reopened after selecting a workspace ([#6058](https://github.com/getpaseo/paseo/pull/6058))
- Fixed tapping the context ring and long-pressing a workspace tab doing nothing on native tablets ([#5713](https://github.com/getpaseo/paseo/pull/5713) by [@JichenZhang](https://github.com/JichenZhang))
- Fixed iPad chat text keeping its old width after the pane resizes ([#5716](https://github.com/getpaseo/paseo/pull/5716))
- Fixed the context ring filling from three o'clock instead of twelve on web and desktop ([#5598](https://github.com/getpaseo/paseo/pull/5598))
- Fixed browser annotation screenshots capturing the wrong region when the app is zoomed ([#5703](https://github.com/getpaseo/paseo/pull/5703))
- Fixed the desktop app launching a `daemon status` process every second when no local daemon runs ([#5636](https://github.com/getpaseo/paseo/pull/5636))
- Fixed the `/` menu listing `/clear` and `/exit` in a draft before a project or model is chosen ([#5594](https://github.com/getpaseo/paseo/pull/5594) by [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed `paseo agent delete --all` and `--cwd` leaving archived agents behind ([#6027](https://github.com/getpaseo/paseo/pull/6027) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed `paseo agent` commands reporting a generic failure instead of `AGENT_NOT_FOUND` for an unknown agent ID ([#6053](https://github.com/getpaseo/paseo/pull/6053))
- Fixed `paseo agent open` opening Desktop and exiting 0 for an agent that does not exist ([#5727](https://github.com/getpaseo/paseo/pull/5727))
- Fixed `paseo restart` exiting with `RESTART_NOT_CONFIRMED` when provider checks take more than a second ([#6009](https://github.com/getpaseo/paseo/pull/6009))
- Fixed `paseo schedule update --no-max-runs` and `--no-expires-in` failing before reaching the daemon ([#5973](https://github.com/getpaseo/paseo/pull/5973) by [@Mar-garet](https://github.com/Mar-garet))
- Fixed `daemon.log` saying nothing when a resumed Claude agent's transcript is missing or cannot be read ([#5818](https://github.com/getpaseo/paseo/pull/5818) by [@gabrielgiordan](https://github.com/gabrielgiordan))
- Fixed reloading a plugin adding `[System Error] Provider connection closed` to finished chats on its provider ([#5579](https://github.com/getpaseo/paseo/pull/5579))
- Fixed `paseo plugin add .` looking for the plugin in the daemon's directory instead of the CLI's ([#6239](https://github.com/getpaseo/paseo/pull/6239))
- Fixed plugin settings screens on desktop having no way back to the Plugins page ([#5620](https://github.com/getpaseo/paseo/pull/5620))
- Fixed plugin client code failing to import npm packages that declare only `main` or `module` ([#5838](https://github.com/getpaseo/paseo/pull/5838))
- Fixed the SDK's `send()` and `run()` rejecting `activeTurnBehavior` in TypeScript ([#5605](https://github.com/getpaseo/paseo/pull/5605) by [@wjxdy](https://github.com/wjxdy))
- Fixed bundling `@getpaseo/client` from npm failing with `Could not resolve "@getpaseo/relay/e2ee"` ([#5815](https://github.com/getpaseo/paseo/pull/5815))

## 0.10.3 - 2026-10-02

### Added

- Added a confirmation before a pairing link connects to a new host or to a saved host whose key or relay changed ([#5753](https://github.com/getpaseo/paseo/pull/5753))

## 0.10.2 - 2026-09-30

### Fixed

- Fixed OpenCode v2 turns longer than five minutes failing with `UND_ERR_HEADERS_TIMEOUT` ([#5674](https://github.com/getpaseo/paseo/pull/5674))
- Fixed the context meter staying empty during OpenCode v2 turns and disappearing after them ([#5710](https://github.com/getpaseo/paseo/pull/5710) by [@mcowger](https://github.com/mcowger))
- Fixed OpenCode v2 question cards showing only the header and offering no typed answer ([#5679](https://github.com/getpaseo/paseo/pull/5679))
- Fixed OpenCode v2 patch edits from GPT models showing as a raw Patch card instead of an edit diff ([#5696](https://github.com/getpaseo/paseo/pull/5696))
- Fixed completed OpenCode v2 edits showing no diff ([#5609](https://github.com/getpaseo/paseo/pull/5609))

## 0.10.1 - 2026-09-29

### Added

- Added Claude Sonnet 5.5 for Claude Code 2.1.284 and newer ([#5583](https://github.com/getpaseo/paseo/pull/5583) by [@yangqi](https://github.com/yangqi))

### Fixed

- Fixed OpenCode chats failing with "Variant unavailable" after switching to a model without the selected thinking level ([#5587](https://github.com/getpaseo/paseo/pull/5587))
- Fixed rewinding a Codex chat dropping its custom provider and Paseo tools ([#5345](https://github.com/getpaseo/paseo/pull/5345) by [@zbaibg](https://github.com/zbaibg))
- Fixed streamed replies joining lines of code blocks and Mermaid diagrams until the chat reloads ([#5577](https://github.com/getpaseo/paseo/pull/5577))
- Fixed a subagent opened from a split pane opening in a different pane ([#5451](https://github.com/getpaseo/paseo/pull/5451))
- Fixed archiving a custom Codex provider's agent leaving its session in Import session ([#5572](https://github.com/getpaseo/paseo/pull/5572))
- Fixed the `/` menu of a custom Codex provider with its own `CODEX_HOME` listing the daemon's prompts instead of its own ([#5450](https://github.com/getpaseo/paseo/pull/5450))
- Fixed a background `send_agent_prompt` returning `idle` for a prompt the agent accepted ([#5386](https://github.com/getpaseo/paseo/pull/5386))
- Fixed Windows file-link tooltips showing the full path for files inside the workspace ([#1987](https://github.com/getpaseo/paseo/pull/1987))
- Fixed terminal profiles that run `cursor-agent` showing the generic terminal icon ([#5379](https://github.com/getpaseo/paseo/pull/5379))

## 0.10.0 - 2026-09-28

### Added

- Added OpenCode v2 support, selected automatically from the installed `opencode` version ([#5198](https://github.com/getpaseo/paseo/pull/5198), [#5526](https://github.com/getpaseo/paseo/pull/5526) by [@karrots](https://github.com/karrots), [@dsingal0](https://github.com/dsingal0), [@gszep](https://github.com/gszep))
- Added task lists from rpiv-todo, pi-goal-x, and Pi's example todo extension to Pi chats ([#5309](https://github.com/getpaseo/paseo/pull/5309))
- Added subagent runs from pi-subagents, Tintinweb pi-subagents, and Gotgenes pi-subagents to the Subagents track ([#5309](https://github.com/getpaseo/paseo/pull/5309))
- Added rpiv-ask-user-question dialogs to Pi chats as one question form ([#5309](https://github.com/getpaseo/paseo/pull/5309))
- Added password checks to relay connections, rejecting an incorrect daemon password; a follow-up release will require the password ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- Added a password field to Add host, pairing links, and QR pairing for password-protected daemons ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- Added `relay://` connection strings to `paseo daemon pair` ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- Added OMP Ask option descriptions to question cards on OMP 17.4.2 and newer ([#3628](https://github.com/getpaseo/paseo/pull/3628) by [@joeshull](https://github.com/joeshull))

### Changed

- Changed the CLI and desktop app to connect to a password-protected daemon on the same machine without asking for the password ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- Changed a host rejected for its password to show "Password required" or "Incorrect password" on the host and Connections pages ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- Reorganized Settings into General, Sidebar, Chat, Terminal, Browser, and Open location pages ([#5459](https://github.com/getpaseo/paseo/pull/5459))

### Fixed

- Fixed direct connections failing when the daemon password contains spaces or characters such as `@` or `/` ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- Fixed existing OpenCode agents failing with `ECONNREFUSED` after the OpenCode server restarts ([#5338](https://github.com/getpaseo/paseo/pull/5338))
- Fixed messages OpenCode adds on its own appearing in the chat as if the user typed them ([#5434](https://github.com/getpaseo/paseo/pull/5434))
- Fixed the daemon stopping when `daemon.log` cannot be written, such as on a full disk ([#5445](https://github.com/getpaseo/paseo/pull/5445))
- Fixed the daemon crashing when opening an archived ACP agent whose worktree was removed ([#5439](https://github.com/getpaseo/paseo/pull/5439) by [@qinkangdeid](https://github.com/qinkangdeid))
- Fixed existing workspaces missing from the sidebar after the app starts, including after later restarts ([#5394](https://github.com/getpaseo/paseo/pull/5394))
- Fixed agents on a custom Claude provider with its own `CLAUDE_CONFIG_DIR` opening with an empty chat after a daemon restart ([#5437](https://github.com/getpaseo/paseo/pull/5437))
- Fixed a custom Codex provider's sessions missing from Import session ([#5446](https://github.com/getpaseo/paseo/pull/5446))
- Fixed Update daemon and Restart in host settings failing when a provider's version check takes over 1.5s ([#5372](https://github.com/getpaseo/paseo/pull/5372))
- Fixed `paseo --host <other daemon> run` failing with "Caller agent not found" from inside an agent session ([#5392](https://github.com/getpaseo/paseo/pull/5392))
- Fixed a Pi chat rewind going back further than the picked message after an earlier rewind ([#5383](https://github.com/getpaseo/paseo/pull/5383))
- Fixed a Pi chat rewind being undone when the daemon restarts ([#5432](https://github.com/getpaseo/paseo/pull/5432))
- Fixed Pi agents started without a model ignoring Pi's configured default model ([#5343](https://github.com/getpaseo/paseo/pull/5343))
- Fixed project skills in a new agent's `/` menu staying stale after the checkout switches branches ([#5415](https://github.com/getpaseo/paseo/pull/5415))
- Fixed slash commands missing from a new agent's `/` menu on custom ACP providers ([#5411](https://github.com/getpaseo/paseo/pull/5411))
- Fixed a parent agent receiving a child's finish notification twice after prompting the running child ([#5407](https://github.com/getpaseo/paseo/pull/5407))
- Fixed a blocking `send_agent_prompt` that outlasts its 30s wait never notifying the caller when the child finishes ([#5347](https://github.com/getpaseo/paseo/pull/5347))
- Fixed OSC 8 terminal links showing a navigation prompt and opening a blank Paseo window ([#5388](https://github.com/getpaseo/paseo/pull/5388) by [@liujin0506](https://github.com/liujin0506))
- Fixed the Theme menu not scrolling when plugin themes overflow the window ([#5374](https://github.com/getpaseo/paseo/pull/5374))
- Fixed a message from today's weekday last week showing only the weekday instead of its date ([#5341](https://github.com/getpaseo/paseo/pull/5341))
- Fixed `paseo daemon set-password` exiting silently when stdin is not a terminal ([#5358](https://github.com/getpaseo/paseo/pull/5358))

## 0.9.2 - 2026-09-24

### Added

- Added structured Claude Code launch arguments for session configuration and plugins ([#5206](https://github.com/getpaseo/paseo/pull/5206))

### Improved

- Reduced background Git polling for repositories the watcher cannot observe ([#5170](https://github.com/getpaseo/paseo/pull/5170))
- Reduced Add Project directory search time on large home directories ([#5190](https://github.com/getpaseo/paseo/pull/5190))

### Fixed

- Fixed the daemon becoming unresponsive when ignored directories appear after a workspace opens ([c3e1e08](https://github.com/getpaseo/paseo/commit/c3e1e084a068e5895710c43b034ced8ebef256e8) by [@Marcus172](https://github.com/Marcus172))
- Fixed daemon memory growing after client connections close ([9978988](https://github.com/getpaseo/paseo/commit/9978988e35409a018a52d0d7646f18b51e562346))
- Fixed a project folder ending in a space crashing the app on load ([#5205](https://github.com/getpaseo/paseo/pull/5205) by [@L4XB](https://github.com/L4XB))
- Fixed workspace labels missing when an agent screen opens before the sidebar ([#5079](https://github.com/getpaseo/paseo/pull/5079) by [@morven-ai](https://github.com/morven-ai))
- Fixed workspaces disappearing when their disk or network share is unavailable ([#5227](https://github.com/getpaseo/paseo/pull/5227))
- Fixed a failed session import making an archived worktree impossible to restore ([#5238](https://github.com/getpaseo/paseo/pull/5238))
- Fixed archived agent logs failing after Paseo removes their worktree ([#5229](https://github.com/getpaseo/paseo/pull/5229))
- Fixed a newly created branch pushing to the default branch through an inherited upstream ([#5249](https://github.com/getpaseo/paseo/pull/5249))
- Fixed fork checkout pull requests disappearing from the workspace after refresh ([#5221](https://github.com/getpaseo/paseo/pull/5221))
- Fixed agent-created local workspaces accepting a missing path or file ([#5322](https://github.com/getpaseo/paseo/pull/5322))
- Fixed chat uploads replacing valid characters in original file names with underscores ([#5317](https://github.com/getpaseo/paseo/pull/5317))
- Fixed multi-select questions dropping checked options or a typed Other answer ([#5320](https://github.com/getpaseo/paseo/pull/5320) by [@ThePharmer](https://github.com/ThePharmer))
- Fixed Android Back leaving the screen while a bottom sheet is open ([#5245](https://github.com/getpaseo/paseo/pull/5245))
- Fixed voice mode playing the thinking tone between spoken reply segments ([#5281](https://github.com/getpaseo/paseo/pull/5281))
- Fixed a Claude slash command sent with an attachment reaching Claude as plain text ([#5240](https://github.com/getpaseo/paseo/pull/5240) by [@joecorkerton](https://github.com/joecorkerton))
- Fixed Claude rewind after a turn that received no response ([#5285](https://github.com/getpaseo/paseo/pull/5285))
- Fixed Claude rewind after a turn containing subagent messages ([#5289](https://github.com/getpaseo/paseo/pull/5289))
- Fixed repeated agent history after refresh when a durable timeline store is configured ([#5286](https://github.com/getpaseo/paseo/pull/5286))
- Fixed an OMP custom message ending a turn before the provider finished ([#3258](https://github.com/getpaseo/paseo/pull/3258))
- Fixed a stopped OMP turn appearing as a failed turn ([#5243](https://github.com/getpaseo/paseo/pull/5243))
- Fixed Stop refusing to settle a Pi or OMP agent whose runtime has exited ([#5235](https://github.com/getpaseo/paseo/pull/5235))
- Fixed OpenCode agents ignoring their configured permission rules ([#5296](https://github.com/getpaseo/paseo/pull/5296) by [@gurvancampion](https://github.com/gurvancampion))
- Fixed Codex Default and Read-only modes sending approval requests to Auto-review ([#5239](https://github.com/getpaseo/paseo/pull/5239) by [@HMWCS](https://github.com/HMWCS))
- Fixed Cursor agent creation after switching from a Fast model to one without Fast ([#5274](https://github.com/getpaseo/paseo/pull/5274) by [@gengjiawen](https://github.com/gengjiawen))
- Fixed the Fast control missing for GPT-6 Sol and GPT-6 Luna in Codex ([#5273](https://github.com/getpaseo/paseo/pull/5273) by [@basilk15](https://github.com/basilk15), [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed Claude's configured Fable model missing from the model picker ([#5326](https://github.com/getpaseo/paseo/pull/5326) by [@noahg9](https://github.com/noahg9))
- Fixed ACP terminals started by the daemon using the wrong agent identity ([#5248](https://github.com/getpaseo/paseo/pull/5248))
- Fixed an agent's completed plugin session appearing failed after a daemon restart ([#5253](https://github.com/getpaseo/paseo/pull/5253))
- Fixed plugin reload crashing its subprocess while a provider session closes ([#5231](https://github.com/getpaseo/paseo/pull/5231))
- Fixed a failed plugin provider request crashing the daemon ([#5298](https://github.com/getpaseo/paseo/pull/5298))
- Fixed Hub executions being unable to title workspaces they create ([#5302](https://github.com/getpaseo/paseo/pull/5302))
- Fixed an invalid schedule file preventing the daemon from starting ([#5301](https://github.com/getpaseo/paseo/pull/5301))
- Fixed an empty `paseo.pid` preventing the daemon from starting ([#5306](https://github.com/getpaseo/paseo/pull/5306))
- Fixed a recycled daemon PID preventing startup after a reboot ([#5277](https://github.com/getpaseo/paseo/pull/5277))
- Fixed daemon startup failing on `config.json` saved with a UTF-8 byte order mark ([#5315](https://github.com/getpaseo/paseo/pull/5315))
- Fixed background daemon startup errors missing from the reported log file ([#5332](https://github.com/getpaseo/paseo/pull/5332))
- Fixed CLI errors for invalid `config.json` omitting the file and failing field ([#5337](https://github.com/getpaseo/paseo/pull/5337))
- Fixed the CLI suggesting daemon startup after a password rejection ([#5310](https://github.com/getpaseo/paseo/pull/5310))
- Fixed Open in editor missing for a password-protected desktop daemon ([#5335](https://github.com/getpaseo/paseo/pull/5335))
- Fixed `paseo permit ls --json` shortening request IDs needed by `permit allow` and `permit deny` ([#5305](https://github.com/getpaseo/paseo/pull/5305))
- Fixed a replica cache read spinning when its store keeps rejecting writes ([#5290](https://github.com/getpaseo/paseo/pull/5290))
- Fixed the MiniMax card showing a raw error for an inactive token subscription ([#5258](https://github.com/getpaseo/paseo/pull/5258))
- Fixed modified Backspace being rejected as a custom shortcut ([#5224](https://github.com/getpaseo/paseo/pull/5224))
- Fixed multi-step shortcuts failing when the app updates between steps ([#5255](https://github.com/getpaseo/paseo/pull/5255) by [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed multi-step shortcuts failing when the second step holds a modifier ([#5272](https://github.com/getpaseo/paseo/pull/5272))
- Fixed rebound pane-focus shortcuts failing while typing ([#5287](https://github.com/getpaseo/paseo/pull/5287))

## 0.9.1 - 2026-09-22

### Added

- Added Opus 5.5 to the Claude catalog as its default model, with a 1M context window and Fast Mode, on Claude Code 2.1.280 and newer ([#5200](https://github.com/getpaseo/paseo/pull/5200) by [@leonardourci](https://github.com/leonardourci), [@sebgalind0](https://github.com/sebgalind0), [@rp4ri](https://github.com/rp4ri))

### Fixed

- Fixed the sidebar keeping only recently changed conversations after the app reconnects to a daemon ([#5189](https://github.com/getpaseo/paseo/pull/5189) by [@bagutzu](https://github.com/bagutzu))
- Fixed Import session offering only the newest 100 Codex conversations ([#5174](https://github.com/getpaseo/paseo/pull/5174) by [@3ae3ae](https://github.com/3ae3ae))
- Fixed a Claude model whose ID carries a minor version, such as Opus 5.5, reverting to its major version in the composer once a turn finished ([#5200](https://github.com/getpaseo/paseo/pull/5200))

## 0.9.0 - 2026-09-22

### Added

- Added Cmd/Ctrl+F Find to file panes, with replacement in editable files ([#4589](https://github.com/getpaseo/paseo/pull/4589))
- Added Cmd/Ctrl+F Find to terminal scrollback ([#4650](https://github.com/getpaseo/paseo/pull/4650))
- Added Cmd/Ctrl+F Find to chat, including messages outside the loaded history window ([#4765](https://github.com/getpaseo/paseo/pull/4765))
- Added Jump to file to mobile Changes, opening the changed-files tree in a sheet ([#4861](https://github.com/getpaseo/paseo/pull/4861))
- Added automatic Pull request tab opening once per workspace when a PR is detected ([#4956](https://github.com/getpaseo/paseo/pull/4956))
- Added expandable plan cards, with rejected plans collapsed by default ([#4756](https://github.com/getpaseo/paseo/pull/4756))
- Added an attachment placeholder with a spinner while a selected file uploads ([#4958](https://github.com/getpaseo/paseo/pull/4958))
- Added match highlighting to the workspace, agent, project, and branch fields in History search ([#4945](https://github.com/getpaseo/paseo/pull/4945))

### Plugins

- Added plugin installation from npm, including scoped packages, versions, tags, and ranges ([#4975](https://github.com/getpaseo/paseo/pull/4975))
- Added `paseo plugin update` with `--all`, `--check`, and `--yes`, showing the current and proposed revision before approval ([#4975](https://github.com/getpaseo/paseo/pull/4975))
- Added each plugin's description, source, and installed revision to Settings → Plugins ([#4975](https://github.com/getpaseo/paseo/pull/4975))
- Added an optional `serverId` to `navigation.openAgent()` and `navigation.openWorkspace()` ([#4942](https://github.com/getpaseo/paseo/pull/4942))
- Added host discovery through `useHosts()` and host-targeted SDK clients through `getPaseoClient(serverId)` ([#4971](https://github.com/getpaseo/paseo/pull/4971))
- Added `openExternalUrl()` and `<ExternalLink>` for opening a URL outside Paseo ([#4972](https://github.com/getpaseo/paseo/pull/4972))
- Added `navigation.openBrowser()` for opening a URL in a workspace browser on desktop ([#4972](https://github.com/getpaseo/paseo/pull/4972))
- Added a server settings handle returned by `registerSettings()` with `read()` and `subscribe()` ([#4674](https://github.com/getpaseo/paseo/pull/4674) by [@mcowger](https://github.com/mcowger))
- Changed `assistant_message` transformers to receive the whole accumulated message on each update ([#4675](https://github.com/getpaseo/paseo/pull/4675) by [@mcowger](https://github.com/mcowger), [@jegork](https://github.com/jegork))
- Changed `tool_call` transformers to receive every original call before Overview groups them ([#4675](https://github.com/getpaseo/paseo/pull/4675))
- Fixed a plugin session losing its host API permanently after its heartbeat lease expired ([#4912](https://github.com/getpaseo/paseo/pull/4912) by [@gpambrozio](https://github.com/gpambrozio))
- Fixed plugin build commands failing with `spawn npm ENOENT` on Windows ([#4776](https://github.com/getpaseo/paseo/pull/4776) by [@ABorakati](https://github.com/ABorakati))
- Fixed ACP text chunks without a `messageId` splitting one reply into a message per chunk ([#4701](https://github.com/getpaseo/paseo/pull/4701) by [@L4XB](https://github.com/L4XB))
- Fixed nested provider subagents appearing as direct children of the root agent ([#4970](https://github.com/getpaseo/paseo/pull/4970))

### Changed

- Changed History search to keep results chronological in date buckets instead of reordering by relevance ([#4945](https://github.com/getpaseo/paseo/pull/4945))
- Changed workspace Restore to keep the archived agent selected, with its own Unarchive action ([#4736](https://github.com/getpaseo/paseo/pull/4736))
- Changed the workspace error screen's Retry to Reload, which reopens at the project picker ([#4598](https://github.com/getpaseo/paseo/pull/4598))
- Changed closing the last content tab to leave the New launcher instead of an unusable pane ([#4844](https://github.com/getpaseo/paseo/pull/4844))
- Changed `paseo daemon start` to read persistent configuration; removed configuration flags fail with migration instructions ([#4575](https://github.com/getpaseo/paseo/pull/4575))

### Improved

- Bold, italics, strikethrough, inline code, and link labels stay formatted while a reply streams ([#4742](https://github.com/getpaseo/paseo/pull/4742))
- Reduced time to first voice audio from 4.80s to 0.95s on a three-sentence reply ([#4927](https://github.com/getpaseo/paseo/pull/4927))
- Reduced cold diff generation from 11.45s to 2.65s on a 213-file workspace ([#4676](https://github.com/getpaseo/paseo/pull/4676))
- Reduced desktop memory use, from 290.5 MiB to 152.1 MiB RSS in the Electron main process after loading daemon management ([#5007](https://github.com/getpaseo/paseo/pull/5007))
- Kept open chats subscribed across view eviction, app backgrounding, and reconnect ([#4863](https://github.com/getpaseo/paseo/pull/4863))
- Added reconnection and Updating messages status to the chat toast ([#4863](https://github.com/getpaseo/paseo/pull/4863))
- Kept the app responsive during large uploads by yielding between 128 KiB chunks ([#4958](https://github.com/getpaseo/paseo/pull/4958))
- Let resident browser pages idle between screenshots while the desktop window is hidden ([#4646](https://github.com/getpaseo/paseo/pull/4646))

### Fixed

- Fixed the daemon exhausting its heap in long conversations with cumulative tool output ([#4838](https://github.com/getpaseo/paseo/pull/4838))
- Fixed repeated submissions creating several workspaces or agents for one intent ([#4442](https://github.com/getpaseo/paseo/pull/4442))
- Fixed a crash loop after closing the last content tab in a workspace ([#4844](https://github.com/getpaseo/paseo/pull/4844))
- Fixed New Agent crashing when an enabled provider published duplicate model IDs ([#4839](https://github.com/getpaseo/paseo/pull/4839))
- Fixed long drafts growing behind the chat header on Android and iOS ([#4824](https://github.com/getpaseo/paseo/pull/4824))
- Fixed the Android composer growing taller when the keyboard closed ([#4902](https://github.com/getpaseo/paseo/pull/4902))
- Fixed the Android composer keeping its height after hold-to-delete emptied a draft ([#4946](https://github.com/getpaseo/paseo/pull/4946))
- Fixed New workspace setup content not moving up as the composer grows ([#4973](https://github.com/getpaseo/paseo/pull/4973))
- Fixed the Android timeline scrolling away when tapping or selecting text in a chat ([#5013](https://github.com/getpaseo/paseo/pull/5013))
- Fixed Paste image failing before an attachment reached the composer on Android ([#4758](https://github.com/getpaseo/paseo/pull/4758))
- Fixed provider and model pickers not responding on Android tablets ([#4845](https://github.com/getpaseo/paseo/pull/4845) by [@cjcrjc](https://github.com/cjcrjc), [@mkuhl](https://github.com/mkuhl))
- Fixed Linux desktop packages launching without the Chromium sandbox ([#4447](https://github.com/getpaseo/paseo/pull/4447))
- Fixed `paseo daemon stop` shutting down a daemon other than the selected one ([#4575](https://github.com/getpaseo/paseo/pull/4575))
- Fixed restored archived workspaces showing empty Changes and Commits ([#4926](https://github.com/getpaseo/paseo/pull/4926))
- Fixed a rejected plan appearing below the follow-up message that rejected it ([#4756](https://github.com/getpaseo/paseo/pull/4756))
- Fixed Cmd/Ctrl+F not opening chat Find while the composer had focus ([#4991](https://github.com/getpaseo/paseo/pull/4991))
- Fixed the linked pull request going undetected when a branch remote is a repository URL ([#4862](https://github.com/getpaseo/paseo/pull/4862))
- Fixed a plugin's filtered agent list replacing the app's own directory subscription ([#4596](https://github.com/getpaseo/paseo/pull/4596))
- Fixed an updated app rejecting daemons that lack independent subscriptions ([#4737](https://github.com/getpaseo/paseo/pull/4737))
- Fixed workspace and agent creation failing or leaving agent titles at "Loading…" on 0.8.0 and older daemons ([#4895](https://github.com/getpaseo/paseo/pull/4895))
- Fixed Cursor models showing another model's thinking options ([#4180](https://github.com/getpaseo/paseo/pull/4180) by [@fidelix](https://github.com/fidelix))
- Fixed Pi model pickers offering thinking levels the model does not support ([#4413](https://github.com/getpaseo/paseo/pull/4413) by [@mcowger](https://github.com/mcowger), [@therainisme](https://github.com/therainisme))
- Fixed Pi sessions reporting the requested thinking level instead of the one Pi applied ([#4413](https://github.com/getpaseo/paseo/pull/4413))
- Fixed voice-chat user messages showing the internal prompt wrapper instead of the transcript ([#4927](https://github.com/getpaseo/paseo/pull/4927))
- Fixed History and Command Center search matching a query assembled from letters in separate words ([#4945](https://github.com/getpaseo/paseo/pull/4945))
- Fixed workspace titles truncating early on touch layouts behind hidden diff stats ([#4698](https://github.com/getpaseo/paseo/pull/4698))
- Fixed the Explorer showing `+0 -0` and "No changes" while being dragged open ([#4861](https://github.com/getpaseo/paseo/pull/4861))
- Fixed the reconnect toast restarting its entrance animation when opening a saved chat ([#4925](https://github.com/getpaseo/paseo/pull/4925))
- Fixed raised shadows around Android file rows in the changed-files sheet ([#4898](https://github.com/getpaseo/paseo/pull/4898))

## 0.8.0 - 2026-09-10

Paseo 0.8 adds plugin header buttons, custom providers, and richer chat components, alongside fixes for desktop updates and mobile keyboards.

**Before upgrading:** the macOS desktop app now requires macOS 13 or newer; Linux and Windows support is unchanged. Plugins written for 0.7 need the [0.8 migration guide](https://paseo.sh/docs/plugins/v0.8/migration), including separate client/server entries and the revised composer pill API.

### Added

- Added answer forms for Codex questions asked while the agent continues working ([#4587](https://github.com/getpaseo/paseo/pull/4587))
- Added Mark as unread to finished workspaces in the sidebar menu ([#3603](https://github.com/getpaseo/paseo/pull/3603) by [@edihasaj](https://github.com/edihasaj))
- Added an in-app What's new sheet in the help menu, Settings → About, and desktop update callout ([#4576](https://github.com/getpaseo/paseo/pull/4576))
- Added Import session to the sidebar footer, History, and Command Center ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- Added search, pagination, and workspace filtering to Import session ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- Added sidebar item reordering and visibility controls in Appearance settings ([#4203](https://github.com/getpaseo/paseo/pull/4203))
- Added provider notifications from Pi extensions and OpenCode to the timeline ([#3411](https://github.com/getpaseo/paseo/pull/3411) by [@trim21](https://github.com/trim21))
- Added a fullscreen Mermaid viewer on web and desktop ([#4107](https://github.com/getpaseo/paseo/pull/4107) by [@gengjiawen](https://github.com/gengjiawen))
- Added Copy, Copy line, and Select all to the web diff context menu ([#4229](https://github.com/getpaseo/paseo/pull/4229))
- Added Gajae Code to the ACP provider catalog ([#3471](https://github.com/getpaseo/paseo/pull/3471) by [@Yeachan-Heo](https://github.com/Yeachan-Heo))
- Added per-provider controls for disabling all or selected Paseo tools ([#4277](https://github.com/getpaseo/paseo/pull/4277) by [@mcowger](https://github.com/mcowger))
- Added explicit approval before running setup, automatic terminals, or scripts in fork pull request workspaces ([#4215](https://github.com/getpaseo/paseo/pull/4215))
- Added Hub follow-ups to existing agents, including archived workspace recovery ([#4354](https://github.com/getpaseo/paseo/pull/4354))
- Added provider catalog discovery to Hub executions ([#4242](https://github.com/getpaseo/paseo/pull/4242))

### Plugins

- Added custom providers with their own icons, settings, permissions, and timeline rendering ([#4314](https://github.com/getpaseo/paseo/pull/4314))
- Added provider session recovery after plugin reload ([#4629](https://github.com/getpaseo/paseo/pull/4629) by [@mcowger](https://github.com/mcowger))
- Added custom timeline components and persisted timeline rows ([e34aea2](https://github.com/getpaseo/paseo/commit/e34aea206e6ec7ac2d5fa9766db28fb221ae990c))
- Added client slash commands that run without a provider turn ([e34aea2](https://github.com/getpaseo/paseo/commit/e34aea206e6ec7ac2d5fa9766db28fb221ae990c))
- Added plugin settings screens under Settings → Plugins ([#4357](https://github.com/getpaseo/paseo/pull/4357))
- Added lifecycle hooks for agent creation, turns, permissions, and archive events ([#4435](https://github.com/getpaseo/paseo/pull/4435))
- Added transforms for new agents' provider, model, environment, MCP servers, and workspace isolation ([#4435](https://github.com/getpaseo/paseo/pull/4435))
- Added header buttons and composer pills with actions, menus, custom popovers, and live updates ([#4577](https://github.com/getpaseo/paseo/pull/4577))
- Added custom modal bodies with scrolling, keyboard-aware inputs, and clipboard actions ([#4392](https://github.com/getpaseo/paseo/pull/4392))
- Added terminal creation, input, capture, and management to the SDK ([#4358](https://github.com/getpaseo/paseo/pull/4358))
- Added live project subscriptions through `paseo.projects.subscribe()` ([#3983](https://github.com/getpaseo/paseo/pull/3983) by [@omercnet](https://github.com/omercnet))
- Added permission responses through `agent.respondToPermission()` ([#3985](https://github.com/getpaseo/paseo/pull/3985) by [@omercnet](https://github.com/omercnet))
- Added provider usage queries through `providers.listUsage()` ([#4062](https://github.com/getpaseo/paseo/pull/4062) by [@ivanbrykov](https://github.com/ivanbrykov))
- Added supported Paseo version requirements to plugin manifests ([#4430](https://github.com/getpaseo/paseo/pull/4430))
- Changed plugins to separate client and server entries with runtime-specific SDK imports ([#4347](https://github.com/getpaseo/paseo/pull/4347) by [@liujin0506](https://github.com/liujin0506), [@panrafal](https://github.com/panrafal))
- Changed composer pill registration to use `button`, `registration.update()`, and `registration.remove()` ([#4577](https://github.com/getpaseo/paseo/pull/4577))
- Changed `paseo plugin ls` to show runtime state, installed commit, and load errors without contacting a remote ([#4265](https://github.com/getpaseo/paseo/pull/4265))
- Fixed workspace plugin panels missing from the Explorer menu ([#4446](https://github.com/getpaseo/paseo/pull/4446))

### Changed

- Changed the desktop app to require macOS 13 or newer; macOS 12 stops receiving desktop updates ([#4322](https://github.com/getpaseo/paseo/pull/4322))
- Changed `--host` to a global CLI option: `paseo --host <target> <command>` ([#4238](https://github.com/getpaseo/paseo/pull/4238))
- Changed the sidebar footer Home button to Import session ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- Changed `paseo hub init` and default `paseo hub deploy` to use organization triggers in `.paseo/triggers/` ([#4517](https://github.com/getpaseo/paseo/pull/4517))
- Changed Codex Fast availability to the supported model list, including GPT-6 Astra ([#4640](https://github.com/getpaseo/paseo/pull/4640))
- Changed CLI installs to resolve patched React 19.1.x releases ([#4100](https://github.com/getpaseo/paseo/pull/4100) by [@liujin0506](https://github.com/liujin0506))

### Improved

- Reconnected every host immediately when returning to the app ([#4160](https://github.com/getpaseo/paseo/pull/4160))
- Smoothed mobile keyboard transitions by moving the timeline and composer together ([#4275](https://github.com/getpaseo/paseo/pull/4275))
- Reduced stalls when opening large diffs ([#4574](https://github.com/getpaseo/paseo/pull/4574))
- Reloaded only providers whose configuration changed ([#4332](https://github.com/getpaseo/paseo/pull/4332))
- Removed unsolicited timeline and catalog traffic from idle SDK connections ([#4470](https://github.com/getpaseo/paseo/pull/4470))
- Added macOS updater diagnostics to App Diagnostics ([#4322](https://github.com/getpaseo/paseo/pull/4322))

### Fixed

- Fixed macOS desktop updates closing the app without installing the new version ([#4322](https://github.com/getpaseo/paseo/pull/4322))
- Fixed the desktop updater reporting up to date before release manifests were available ([#4201](https://github.com/getpaseo/paseo/pull/4201))
- Fixed `paseo restart` failing from the desktop-installed CLI on Linux `.deb`, RPM, and tarball installs ([#4207](https://github.com/getpaseo/paseo/pull/4207))
- Fixed the packaged macOS Dock icon rendering oversized ([#4389](https://github.com/getpaseo/paseo/pull/4389))
- Fixed the mobile terminal keyboard closing and reopening when using toolbar keys or Enter ([#4469](https://github.com/getpaseo/paseo/pull/4469))
- Fixed cached conversations and workspace lists failing to appear when live updates arrived during loading ([#4436](https://github.com/getpaseo/paseo/pull/4436))
- Fixed queued messages not sending after a turn completed while the app was in the background ([#4160](https://github.com/getpaseo/paseo/pull/4160))
- Fixed Codex reloads and follow-ups after workspace archive failing with an active-writer error ([#4353](https://github.com/getpaseo/paseo/pull/4353))
- Fixed repeated Claude compaction updates leaving extra Compacting rows spinning ([#4391](https://github.com/getpaseo/paseo/pull/4391) by [@tomgrin10](https://github.com/tomgrin10))
- Fixed Pi agents stuck running after an extension-triggered turn ([#3849](https://github.com/getpaseo/paseo/pull/3849) by [@mjakl](https://github.com/mjakl))
- Fixed delayed workspace creation navigating away after you switched elsewhere ([#2986](https://github.com/getpaseo/paseo/pull/2986) by [@cleiter](https://github.com/cleiter))
- Fixed New workspace losing the selected model after creating a workspace ([#4401](https://github.com/getpaseo/paseo/pull/4401))
- Fixed a crash when the selected provider disappeared during workspace creation ([#4332](https://github.com/getpaseo/paseo/pull/4332))
- Fixed Codex model rows staying on Loading in the model picker ([#4283](https://github.com/getpaseo/paseo/pull/4283) by [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed nested subagents appearing under the root agent instead of their actual parent ([#4321](https://github.com/getpaseo/paseo/pull/4321))
- Fixed repeated tool-call IDs across autonomous turns producing duplicate timeline rows ([140b0bb](https://github.com/getpaseo/paseo/commit/140b0bb716205cf0e00c0ff5b6b3c20af6c79413))
- Fixed Import session loading forever when one provider hung ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- Fixed Import session ignoring Claude Code `/rename` titles ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- Fixed importing a session creating a duplicate workspace for an already-open directory ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- Fixed empty ACP sessions appearing in Import session ([#4335](https://github.com/getpaseo/paseo/pull/4335))
- Fixed restored terminal titles briefly showing Terminal before loading ([#4553](https://github.com/getpaseo/paseo/pull/4553))
- Fixed diff file headers lagging behind while scrolling on web and desktop ([#4240](https://github.com/getpaseo/paseo/pull/4240))
- Fixed Changes and its diff going out of sync when switching between Committed and Uncommitted ([#4199](https://github.com/getpaseo/paseo/pull/4199))
- Fixed Mermaid diagrams shrinking during streaming or becoming corrupted on reload ([#4210](https://github.com/getpaseo/paseo/pull/4210))
- Fixed Settings navigation retaining closed views in memory on desktop ([#4228](https://github.com/getpaseo/paseo/pull/4228))
- Fixed the file watcher missing nested directory changes on Windows ([#4354](https://github.com/getpaseo/paseo/pull/4354))
- Fixed daemon Git commands allowing a repository's `core.fsmonitor` to execute its own command ([#4208](https://github.com/getpaseo/paseo/pull/4208))
- Fixed terminal activity reporting for OpenCode 2 sessions ([#4300](https://github.com/getpaseo/paseo/pull/4300) by [@mr-karan](https://github.com/mr-karan))
- Fixed the website offering downloads for the wrong platform before loading ([#4222](https://github.com/getpaseo/paseo/pull/4222))

## 0.7.2 - 2026-09-02

### Added

- Added active-turn steering for pi agents so new messages reach the running turn without interrupting it ([#3752](https://github.com/getpaseo/paseo/pull/3752) by [@mcowger](https://github.com/mcowger))
- Added declared build commands and monorepo source paths for Git-hosted plugins ([#4158](https://github.com/getpaseo/paseo/pull/4158))

### Improved

- Reduced JS stalls while watching a streaming agent on mobile ([#4190](https://github.com/getpaseo/paseo/pull/4190))

### Fixed

- Fixed large and many-file diffs stalling or crashing while opening and scrolling ([#4174](https://github.com/getpaseo/paseo/pull/4174))
- Fixed mobile sidebar and explorer panels losing their settled position when a JS stall crossed the animation ([#4190](https://github.com/getpaseo/paseo/pull/4190))
- Fixed a single oversized assistant message crashing the timeline by capping rendered content at 32,000 characters ([#4166](https://github.com/getpaseo/paseo/pull/4166))
- Fixed Codex rewind failing on paginated threads with Codex 0.151 and later ([#4119](https://github.com/getpaseo/paseo/pull/4119))
- Fixed Escape closing an image preview also interrupting the running agent ([#4161](https://github.com/getpaseo/paseo/pull/4161))
- Fixed daemon stop and restart on Windows skipping graceful shutdown and orphaning agent processes ([#4168](https://github.com/getpaseo/paseo/pull/4168))
- Fixed OMP startup timing out at 10 seconds regardless of the configured RPC timeout ([#4143](https://github.com/getpaseo/paseo/pull/4143) by [@Juns-g](https://github.com/Juns-g))
- Fixed completed turns without a visible prompt showing no completion time ([#4170](https://github.com/getpaseo/paseo/pull/4170))
- Fixed Explorer renames replacing an existing file when file identity metadata is unavailable ([#4171](https://github.com/getpaseo/paseo/pull/4171))

## 0.7.1 - 2026-09-01

### Added

- Added Claude Fable 5.1 with a 1M context window ([#4179](https://github.com/getpaseo/paseo/pull/4179))

## 0.7.0 - 2026-08-31

### Changed

- Changed the project license to Apache-2.0 ([#3944](https://github.com/getpaseo/paseo/pull/3944))
- Changed Cmd/Ctrl+E to toggle Explorer visibility without selecting a view ([#3896](https://github.com/getpaseo/paseo/pull/3896))
- Changed the default mobile content text size from 15px to 16px ([#4111](https://github.com/getpaseo/paseo/pull/4111))

### Added

- Added plugin installation and updates directly from Git repositories ([#3920](https://github.com/getpaseo/paseo/pull/3920))
- Added plugin-defined timeline transformations and rendering ([#3940](https://github.com/getpaseo/paseo/pull/3940))
- Added SSH connections to existing remote daemons from Desktop and CLI ([#3989](https://github.com/getpaseo/paseo/pull/3989) by [@reidlevesque](https://github.com/reidlevesque))
- Added workspace management and layout actions to the Command Center ([#3013](https://github.com/getpaseo/paseo/pull/3013) by [@cleiter](https://github.com/cleiter))
- Added contextual composer-pill contributions for plugins ([#3956](https://github.com/getpaseo/paseo/pull/3956))
- Added host UI primitives for client plugins ([#3967](https://github.com/getpaseo/paseo/pull/3967))
- Added readable prompts, details, and results for Paseo tool calls ([#4066](https://github.com/getpaseo/paseo/pull/4066))
- Added zoom and pan to workspace images and assistant timeline previews ([#4032](https://github.com/getpaseo/paseo/pull/4032), [#4049](https://github.com/getpaseo/paseo/pull/4049), [#4064](https://github.com/getpaseo/paseo/pull/4064))
- Added opening child folders directly in the preferred desktop editor ([#3615](https://github.com/getpaseo/paseo/pull/3615) by [@caikovsky](https://github.com/caikovsky))
- Added host navigation from plugin surfaces to agents and workspaces ([#3901](https://github.com/getpaseo/paseo/pull/3901) by [@omercnet](https://github.com/omercnet))
- Added host-rendered icons to plugin client surfaces ([#3903](https://github.com/getpaseo/paseo/pull/3903) by [@omercnet](https://github.com/omercnet))
- Added semantic surface, border, success, and warning colors to plugin themes ([#3898](https://github.com/getpaseo/paseo/pull/3898) by [@omercnet](https://github.com/omercnet))
- Added registered project listing to the public plugin SDK ([#3899](https://github.com/getpaseo/paseo/pull/3899) by [@omercnet](https://github.com/omercnet))
- Added PR and MR number search to the Command Center ([#3008](https://github.com/getpaseo/paseo/pull/3008) by [@cleiter](https://github.com/cleiter))
- Added session commands to agent SDK handles ([#3719](https://github.com/getpaseo/paseo/pull/3719) by [@gpambrozio](https://github.com/gpambrozio), [@marvin-ambrozio](https://github.com/marvin-ambrozio))
- Added F-Droid release metadata and stable changelog generation ([#2501](https://github.com/getpaseo/paseo/pull/2501) by [@antonok-edm](https://github.com/antonok-edm))
- Added Astro syntax highlighting to files, the editor, and diffs ([#3997](https://github.com/getpaseo/paseo/pull/3997))

### Improved

- Streamed assistant text at a steady visual rate instead of in arrival lumps ([#3612](https://github.com/getpaseo/paseo/pull/3612) by [@Tommypop2](https://github.com/Tommypop2))
- Painted cached conversations before unrelated cache restoration and network loading ([#3907](https://github.com/getpaseo/paseo/pull/3907))
- Reused one OpenCode helper across ordinary agent sessions instead of spawning one per agent ([#4009](https://github.com/getpaseo/paseo/pull/4009))
- Batched GitHub pull request polling within the reserved API budget ([#3825](https://github.com/getpaseo/paseo/pull/3825) by [@dezchai](https://github.com/dezchai))
- Added manual, action-required, and warning states to GitLab and Gitea checks ([#2337](https://github.com/getpaseo/paseo/pull/2337) by [@nllptrx](https://github.com/nllptrx))
- Kept cold-start pull request status checks on the shared GitHub batch path ([#4025](https://github.com/getpaseo/paseo/pull/4025))

### Fixed

- Fixed the daemon crashing when a Claude or OMP JSONL process closes during a write ([#4048](https://github.com/getpaseo/paseo/pull/4048))
- Fixed Android first-message submissions crashing when the keyboard restarted during composer teardown ([#4044](https://github.com/getpaseo/paseo/pull/4044))
- Fixed long mobile drafts hiding composer controls behind the keyboard ([#4051](https://github.com/getpaseo/paseo/pull/4051))
- Fixed Android timelines shifting when tapping selectable text ([#4090](https://github.com/getpaseo/paseo/pull/4090))
- Fixed web and Electron composers losing focus after submission ([#4067](https://github.com/getpaseo/paseo/pull/4067))
- Fixed Android dictation leaving Bluetooth audio in call-quality routing after capture stopped ([#4069](https://github.com/getpaseo/paseo/pull/4069))
- Fixed dictation retries timing out after an abandoned partial transcript ([#4065](https://github.com/getpaseo/paseo/pull/4065))
- Fixed immediate dictation submissions omitting the newest speech segment ([#3968](https://github.com/getpaseo/paseo/pull/3968))
- Fixed the model selector crashing in iPad desktop layouts ([#3992](https://github.com/getpaseo/paseo/pull/3992) by [@yzim](https://github.com/yzim))
- Fixed OpenCode child-session prompts missing from provider subagent timelines ([#4055](https://github.com/getpaseo/paseo/pull/4055) by [@mcowger](https://github.com/mcowger))
- Fixed archived agents disappearing when opened from History ([#4033](https://github.com/getpaseo/paseo/pull/4033))
- Fixed restored workspace tabs entering reconciliation loops ([#3987](https://github.com/getpaseo/paseo/pull/3987))
- Fixed archived workspaces returning from durable cache ([#3975](https://github.com/getpaseo/paseo/pull/3975))
- Fixed Grok unified-billing accounts showing zero credits instead of weekly usage ([#4029](https://github.com/getpaseo/paseo/pull/4029) by [@Lite-G](https://github.com/Lite-G), [@claude](https://github.com/claude))
- Fixed daemon reconnects stalling while Git processes were queued ([#3945](https://github.com/getpaseo/paseo/pull/3945))
- Fixed slow Pi and OMP startup requests timing out after 30 seconds ([#4008](https://github.com/getpaseo/paseo/pull/4008))
- Fixed commits and squash merges bypassing configured Git signing ([#3976](https://github.com/getpaseo/paseo/pull/3976))
- Fixed Android system navigation covering the Commits controls ([#4005](https://github.com/getpaseo/paseo/pull/4005))
- Fixed new agent work appearing as reopened tasks ([#4068](https://github.com/getpaseo/paseo/pull/4068))
- Fixed Markdown literal characters being replaced by typographic symbols ([#3253](https://github.com/getpaseo/paseo/pull/3253) by [@cleiter](https://github.com/cleiter))
- Fixed rewinding long conversations replaying the complete rebuilt timeline ([#3642](https://github.com/getpaseo/paseo/pull/3642))
- Fixed rewound prompts remaining blank in the mounted iOS composer ([#3946](https://github.com/getpaseo/paseo/pull/3946))
- Fixed native plugin setup and async client callbacks failing on iOS ([#3942](https://github.com/getpaseo/paseo/pull/3942))
- Fixed ACP agents reporting the terminal capability as unavailable ([#3910](https://github.com/getpaseo/paseo/pull/3910) by [@pmilanez](https://github.com/pmilanez))
- Fixed canceled Claude permission requests leaving stale permission cards ([#3792](https://github.com/getpaseo/paseo/pull/3792))
- Fixed plugin daemon sessions hiding agents from non-legacy providers ([#3902](https://github.com/getpaseo/paseo/pull/3902) by [@omercnet](https://github.com/omercnet))
- Fixed manually admitted desktop updates disappearing during readiness checks ([#3865](https://github.com/getpaseo/paseo/pull/3865))
- Fixed mobile Changes and pull-request actions opening outside Explorer ([#3867](https://github.com/getpaseo/paseo/pull/3867))
- Fixed older desktop builds deleting settings written by newer builds ([#3909](https://github.com/getpaseo/paseo/pull/3909) by [@cleiter](https://github.com/cleiter))
- Fixed composer height flashing after returning from Settings ([#3943](https://github.com/getpaseo/paseo/pull/3943))
- Fixed selected workspaces having no visible highlight in the Light theme ([#3922](https://github.com/getpaseo/paseo/pull/3922) by [@wdaubney](https://github.com/wdaubney))
- Fixed the scrolling diff order disagreeing with the Changes tree ([#3913](https://github.com/getpaseo/paseo/pull/3913) by [@cleiter](https://github.com/cleiter))
- Fixed incorrect Spanish translations for Close actions ([#3934](https://github.com/getpaseo/paseo/pull/3934) by [@antonio](https://github.com/antonio))

## 0.6.1 - 2026-08-25

### Improved

- Command Center now matches partial multi-word queries in any order and ranks visible results by relevance ([#2971](https://github.com/getpaseo/paseo/pull/2971) by [@cleiter](https://github.com/cleiter))

### Fixed

- Fixed upgrades placing persisted Side panel tabs inside Explorer instead of an ordinary side pane ([#3861](https://github.com/getpaseo/paseo/pull/3861))
- Fixed Escape leaving Settings open on desktop and web ([#2828](https://github.com/getpaseo/paseo/pull/2828) by [@mcowger](https://github.com/mcowger))
- Fixed branch switches hiding the current pull request or arming auto-archive from an already-merged pull request ([#3799](https://github.com/getpaseo/paseo/pull/3799))

## 0.6.0 - 2026-08-25

### Changed

- Restored the dedicated Explorer sidebar with Files and Changes by default, replacing the empty user-directed Side panel introduced in 0.5.0 ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- Changed content opened to the side to use an ordinary closable workspace pane instead of the Explorer sidebar ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- Restored the resizable combined Explorer dock on tablets ([#3826](https://github.com/getpaseo/paseo/pull/3826))

### Added

- Added per-action settings for opening files, changes, subagents, and pull requests in the main panel or on the side ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- Added New tab and drag support for compatible files, diffs, agents, terminals, pull requests, and plugin panels in Explorer ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- Added standalone Diff tabs while keeping an optional persisted inline-diff mode in Changes ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- Added custom Windows and Linux window controls ([#3826](https://github.com/getpaseo/paseo/pull/3826))

### Fixed

- Fixed OpenCode turns failing when the first event-stream connection stalls during startup ([#3814](https://github.com/getpaseo/paseo/pull/3814))
- Fixed OpenCode prompts starting before the provider reports a ready connection ([#3821](https://github.com/getpaseo/paseo/pull/3821))

## 0.5.2 - 2026-08-24

### Fixed

- Fixed workspaces crashing on Android tablets and foldables in non-compact layouts ([#3760](https://github.com/getpaseo/paseo/pull/3760) by [@jeid64](https://github.com/jeid64))
- Fixed app settings resetting when builds sharing a profile recognize different settings ([#3787](https://github.com/getpaseo/paseo/pull/3787))

## 0.5.1 - 2026-08-23

### Fixed

- Fixed multiline composers stopping resizing after workspace and agent transitions on iOS and Android ([#3740](https://github.com/getpaseo/paseo/pull/3740))

## 0.5.0 - 2026-08-23

### Added

- Added experimental trusted local plugins ([#3222](https://github.com/getpaseo/paseo/pull/3222), [#3446](https://github.com/getpaseo/paseo/pull/3446), [#3465](https://github.com/getpaseo/paseo/pull/3465))
- Added plugin-contributed application themes to Settings → Appearance ([#3602](https://github.com/getpaseo/paseo/pull/3602) by [@ragokan](https://github.com/ragokan))
- Added a user-directed Side panel with independent tabs ([#3287](https://github.com/getpaseo/paseo/pull/3287), [#3605](https://github.com/getpaseo/paseo/pull/3605))
- Added browser-style New tabs with an anchored pane-local chooser ([#3715](https://github.com/getpaseo/paseo/pull/3715), [#3735](https://github.com/getpaseo/paseo/pull/3735))
- Added active-turn steering for Claude, Codex, and OpenCode ([#3394](https://github.com/getpaseo/paseo/pull/3394), [#3580](https://github.com/getpaseo/paseo/pull/3580) by [@mcowger](https://github.com/mcowger))
- Added workspace labels for sidebar organization and filtering ([#3510](https://github.com/getpaseo/paseo/pull/3510) by [@cleiter](https://github.com/cleiter))
- Added live workspace change counts above active agent composers ([#3682](https://github.com/getpaseo/paseo/pull/3682))
- Added workspace panel, tab, and pane actions to the Command Center ([#3685](https://github.com/getpaseo/paseo/pull/3685))
- Added `paseo project` to create, list, rename, and delete projects from the terminal ([#3460](https://github.com/getpaseo/paseo/pull/3460))
- Added `paseo reload` to apply runtime-safe `config.json` changes without restarting the daemon ([#3365](https://github.com/getpaseo/paseo/pull/3365))
- Added Paseo skill management to Host → Agents, including remote hosts ([#3451](https://github.com/getpaseo/paseo/pull/3451))
- Added project filtering to the sidebar display menu ([#3563](https://github.com/getpaseo/paseo/pull/3563) by [@cleiter](https://github.com/cleiter))
- Added optional branch and project names on workspace rows ([#3445](https://github.com/getpaseo/paseo/pull/3445))
- Added drag-and-drop reordering for pinned workspaces ([#3341](https://github.com/getpaseo/paseo/pull/3341))
- Added one-click agent profile creation from the model chooser ([#3533](https://github.com/getpaseo/paseo/pull/3533))
- Added Android Studio to Open in editor ([#3531](https://github.com/getpaseo/paseo/pull/3531), [#3614](https://github.com/getpaseo/paseo/pull/3614) by [@caikovsky](https://github.com/caikovsky))
- Added MiniMax Code to the one-click ACP provider catalog ([#3457](https://github.com/getpaseo/paseo/pull/3457) by [@hetaoBackend](https://github.com/hetaoBackend))
- Added Nix syntax highlighting ([#3110](https://github.com/getpaseo/paseo/pull/3110) by [@Strainy](https://github.com/Strainy))
- Added Svelte syntax highlighting ([#3487](https://github.com/getpaseo/paseo/pull/3487), [#3534](https://github.com/getpaseo/paseo/pull/3534) by [@fiorelorenzo](https://github.com/fiorelorenzo))
- Added guided Hub setup that connects a daemon and deploys a compatible starter workflow ([#3651](https://github.com/getpaseo/paseo/pull/3651), [#3657](https://github.com/getpaseo/paseo/pull/3657), [#3677](https://github.com/getpaseo/paseo/pull/3677))

### Improved

- Restored cached projects, workspaces, agents, and timelines immediately while hosts reconnect ([#3259](https://github.com/getpaseo/paseo/pull/3259), [#3329](https://github.com/getpaseo/paseo/pull/3329))
- Reduced workspace-switch stalls on desktop and Android with long chats ([#3447](https://github.com/getpaseo/paseo/pull/3447), [#3610](https://github.com/getpaseo/paseo/pull/3610))
- Kept composer typing within the frame budget on web and desktop ([#3450](https://github.com/getpaseo/paseo/pull/3450))
- Kept large diffs responsive while expanding, scrolling, and commenting ([#3422](https://github.com/getpaseo/paseo/pull/3422))
- Kept large read-only source previews responsive with bounded rendering ([#3665](https://github.com/getpaseo/paseo/pull/3665))
- Removed complete-transcript disk rewrites from long-running agent timelines ([#3647](https://github.com/getpaseo/paseo/pull/3647))
- Added outcome summaries and failure-first grouping to pull request checks ([#3483](https://github.com/getpaseo/paseo/pull/3483))
- Moved subagent and task trackers into pills above the composer ([#3482](https://github.com/getpaseo/paseo/pull/3482))
- Simplified mobile agent configuration into one options sheet ([#3424](https://github.com/getpaseo/paseo/pull/3424))
- Opened summarized tool-call groups in live sheets on compact layouts ([#3619](https://github.com/getpaseo/paseo/pull/3619))
- Added separate Content text sizing for chat, the composer, Markdown, and review prose ([#3637](https://github.com/getpaseo/paseo/pull/3637))
- Updated Pi usage and context meters during active turns ([#3532](https://github.com/getpaseo/paseo/pull/3532))
- Changed Archive finished to archive every finished subagent in the track ([#3368](https://github.com/getpaseo/paseo/pull/3368))
- Changed automatic Setup tabs to appear only after workspace setup fails ([#3634](https://github.com/getpaseo/paseo/pull/3634))
- Changed Default send in Settings to a dropdown menu ([#3644](https://github.com/getpaseo/paseo/pull/3644))
- Added password-equivalent warnings to pairing links in the desktop app and CLI ([#3734](https://github.com/getpaseo/paseo/pull/3734))
- Corrected Russian UI translations and terminology ([#3586](https://github.com/getpaseo/paseo/pull/3586) by [@timz](https://github.com/timz))

### Fixed

- Fixed CJK IME composition being cancelled in text fields and mobile terminals ([#2811](https://github.com/getpaseo/paseo/pull/2811), [#3343](https://github.com/getpaseo/paseo/pull/3343), [#3391](https://github.com/getpaseo/paseo/pull/3391), [#3462](https://github.com/getpaseo/paseo/pull/3462), [#3517](https://github.com/getpaseo/paseo/pull/3517) by [@northsea4](https://github.com/northsea4), [@jimersylee](https://github.com/jimersylee), [@ZacharyZcR](https://github.com/ZacharyZcR), [@chulmin-dev](https://github.com/chulmin-dev))
- Fixed OpenCode turns failing when their event stream dropped ([#3395](https://github.com/getpaseo/paseo/pull/3395))
- Fixed OpenCode agents timing out during slow or plugin-heavy startup ([#3578](https://github.com/getpaseo/paseo/pull/3578), [#3621](https://github.com/getpaseo/paseo/pull/3621) by [@BrianAguilarWasco](https://github.com/BrianAguilarWasco))
- Fixed an unrelated merged pull request archiving a workspace ([#3425](https://github.com/getpaseo/paseo/pull/3425))
- Fixed Annotate element and Screenshot element doing nothing on loaded desktop browser pages ([#3187](https://github.com/getpaseo/paseo/pull/3187) by [@dgk-dev](https://github.com/dgk-dev))
- Fixed repeated copy and fork footers after heartbeat runs ([#3484](https://github.com/getpaseo/paseo/pull/3484))
- Fixed Cursor plan usage on hosts signed in only through `cursor-agent` ([#3486](https://github.com/getpaseo/paseo/pull/3486) by [@Lite-G](https://github.com/Lite-G))
- Fixed mobile composers retaining sent text after submission ([#3564](https://github.com/getpaseo/paseo/pull/3564))
- Fixed multiline composers retaining stale heights across workspace and draft lifecycles ([#3681](https://github.com/getpaseo/paseo/pull/3681), [#3740](https://github.com/getpaseo/paseo/pull/3740))
- Fixed pull request checkout when the target repository is configured as `upstream` ([#2997](https://github.com/getpaseo/paseo/pull/2997) by [@mcowger](https://github.com/mcowger))
- Fixed composer steers remaining unread while Claude or Codex waited on a permission ([#3585](https://github.com/getpaseo/paseo/pull/3585) by [@cleiter](https://github.com/cleiter))
- Fixed Changes opening an empty comparison after checkout state changes ([#3636](https://github.com/getpaseo/paseo/pull/3636))
- Fixed Pi chats ending in an error state during a successful automatic retry ([#3639](https://github.com/getpaseo/paseo/pull/3639))
- Fixed Claude usage appearing unavailable when macOS Keychain contains multiple credential items ([#3597](https://github.com/getpaseo/paseo/pull/3597) by [@t-benoit](https://github.com/t-benoit))
- Fixed provider usage checks overwriting Claude or Codex credential files ([#3442](https://github.com/getpaseo/paseo/pull/3442) by [@danberindei](https://github.com/danberindei))
- Fixed active Codex agents failing to open when their native thread was archived outside Paseo ([#3334](https://github.com/getpaseo/paseo/pull/3334))
- Fixed agents remaining impossible to stop after the provider had already settled their turn ([#3742](https://github.com/getpaseo/paseo/pull/3742))
- Fixed worktree creation rejecting Git-valid branch names containing uppercase letters, underscores, or dots ([#3591](https://github.com/getpaseo/paseo/pull/3591))
- Fixed project icons showing stale images in New Workspace ([#3600](https://github.com/getpaseo/paseo/pull/3600))
- Fixed malformed SVG project icons crashing the iOS app ([#3711](https://github.com/getpaseo/paseo/pull/3711) by [@omercnet](https://github.com/omercnet))
- Fixed pinning a project's only workspace hiding its New workspace action ([#3722](https://github.com/getpaseo/paseo/pull/3722) by [@yugui923](https://github.com/yugui923))
- Fixed workspace layout changes bypassing timeline retry backoff ([#3736](https://github.com/getpaseo/paseo/pull/3736))
- Fixed fresh installs resolving provider SDK versions that were not validated with the release ([#3678](https://github.com/getpaseo/paseo/pull/3678))

## 0.4.0 - 2026-08-13

### Breaking

- Removed `paseo chat` and `paseo loop` ([#3053](https://github.com/getpaseo/paseo/pull/3053))

### Added

- Added host-wide agent profiles for reusable provider, model, mode, thinking, and feature settings ([#3208](https://github.com/getpaseo/paseo/pull/3208))
- Added workspace file search to Cmd/Ctrl+P ([#3059](https://github.com/getpaseo/paseo/pull/3059))
- Added file and folder actions to Files and Changes ([#3027](https://github.com/getpaseo/paseo/pull/3027) by [@nikuscs](https://github.com/nikuscs))
- Added interactive Mermaid diagrams to chats and Markdown previews ([#2306](https://github.com/getpaseo/paseo/pull/2306) by [@dmeledon](https://github.com/dmeledon))
- Added live task progress above the composer and in the timeline ([#3227](https://github.com/getpaseo/paseo/pull/3227))
- Added a model setting for generated workspace titles, branch names, commits, and pull request drafts ([#3215](https://github.com/getpaseo/paseo/pull/3215))
- Added the supported `@getpaseo/client` TypeScript SDK ([#3141](https://github.com/getpaseo/paseo/pull/3141))
- Added provider installation diagnostics to the CLI ([#3243](https://github.com/getpaseo/paseo/pull/3243))
- Added workspace rename to the CLI ([#3209](https://github.com/getpaseo/paseo/pull/3209) by [@martinhanzik](https://github.com/martinhanzik))

### Improved

- Added a centered reading layout and formatted YAML front matter to Markdown previews ([#3240](https://github.com/getpaseo/paseo/pull/3240))
- Added sidebar grouping to the Command Center ([#3063](https://github.com/getpaseo/paseo/pull/3063) by [@cleiter](https://github.com/cleiter))
- Added every built-in theme to theme shortcuts ([#3214](https://github.com/getpaseo/paseo/pull/3214))
- Removed periodic Git polling for idle workspaces ([#3323](https://github.com/getpaseo/paseo/pull/3323))
- Set provider catalog refreshes to a configurable two-minute deadline ([#3322](https://github.com/getpaseo/paseo/pull/3322))

### Fixed

- Fixed terminal sessions being lost after host sleep or daemon worker stalls ([#3235](https://github.com/getpaseo/paseo/pull/3235), [#3263](https://github.com/getpaseo/paseo/pull/3263))
- Fixed daemon hang when archiving a workspace ([#3107](https://github.com/getpaseo/paseo/pull/3107))
- Fixed New Workspace crash on Android when projects span multiple hosts ([#3241](https://github.com/getpaseo/paseo/pull/3241))
- Fixed provider cache exhausting Android local storage ([#3234](https://github.com/getpaseo/paseo/pull/3234))
- Fixed dictation recordings being lost during connection interruptions ([#3159](https://github.com/getpaseo/paseo/pull/3159))
- Fixed new workspaces reusing an existing worktree ([#3224](https://github.com/getpaseo/paseo/pull/3224))
- Fixed new worktrees ignoring the setup command saved in Project Settings ([#3233](https://github.com/getpaseo/paseo/pull/3233))
- Fixed new worktrees becoming dirty when the selected base contained a different `paseo.json` ([#3311](https://github.com/getpaseo/paseo/pull/3311))
- Fixed removed hosts continuing to receive push notifications ([#3176](https://github.com/getpaseo/paseo/pull/3176))
- Fixed delegated-agent notifications stopping after permission prompts or workspace closure ([#3177](https://github.com/getpaseo/paseo/pull/3177), [#3192](https://github.com/getpaseo/paseo/pull/3192) by [@thomasvan](https://github.com/thomasvan), [@wilgon456](https://github.com/wilgon456))
- Fixed OMP agent startup when model catalogs exceed the protocol-v1 frame limit ([#3184](https://github.com/getpaseo/paseo/pull/3184) by [@pi3123](https://github.com/pi3123))
- Fixed OpenCode models being unable to return to their default variant ([#3281](https://github.com/getpaseo/paseo/pull/3281))
- Fixed completed Codex subagents remaining marked active ([#3188](https://github.com/getpaseo/paseo/pull/3188) by [@Strainy](https://github.com/Strainy))
- Fixed Codex compaction leaving turns marked as working ([#3211](https://github.com/getpaseo/paseo/pull/3211) by [@edihasaj](https://github.com/edihasaj))
- Fixed Cursor usage with current Cursor logins ([#2704](https://github.com/getpaseo/paseo/pull/2704) by [@QuteSaltyFish](https://github.com/QuteSaltyFish))
- Fixed SVG project icons rendering as blank on mobile ([#2579](https://github.com/getpaseo/paseo/pull/2579) by [@colonelpanic8](https://github.com/colonelpanic8))
- Fixed crash when persisted cache was incompatible ([#3289](https://github.com/getpaseo/paseo/pull/3289))
- Fixed open delegated agents being archived with their parent ([#3279](https://github.com/getpaseo/paseo/pull/3279))
- Fixed agent creation when profiles carried modes unsupported by the selected provider ([#3331](https://github.com/getpaseo/paseo/pull/3331))
- Fixed Claude agents waiting on Paseo's ten-minute MCP timeout ([#3315](https://github.com/getpaseo/paseo/pull/3315))
- Fixed Copy resume command for Hermes agents ([#3300](https://github.com/getpaseo/paseo/pull/3300) by [@desmond-rai](https://github.com/desmond-rai))

## 0.3.1 - 2026-08-09

### Added

- Unassign keyboard shortcuts and see the effective bindings in shortcut help ([#2510](https://github.com/getpaseo/paseo/pull/2510) by [@cleiter](https://github.com/cleiter), [#2985](https://github.com/getpaseo/paseo/pull/2985) by [@cleiter](https://github.com/cleiter))
- Choose a Pure black theme ([#3012](https://github.com/getpaseo/paseo/pull/3012) by [@shrimpwtf](https://github.com/shrimpwtf))

### Improved

- Running agents use a clearer animated status ring ([c0daf8e](https://github.com/getpaseo/paseo/commit/c0daf8e066e0d7379723a2a6ddea20afc71ead20) by [@cleiter](https://github.com/cleiter))
- Workspace Git updates stay responsive under file-watcher failures, heavy Git activity, and large shared-worktree repositories ([#3056](https://github.com/getpaseo/paseo/pull/3056), [#3033](https://github.com/getpaseo/paseo/pull/3033) by [@dwyanewang](https://github.com/dwyanewang), [#3078](https://github.com/getpaseo/paseo/pull/3078))
- Kimi usage refreshes correctly and shows five-hour limits and reasoning levels ([#2743](https://github.com/getpaseo/paseo/pull/2743) by [@UnbrokenHunter](https://github.com/UnbrokenHunter))
- Resize the desktop sidebar with touch ([#2953](https://github.com/getpaseo/paseo/pull/2953) by [@colonelpanic8](https://github.com/colonelpanic8))

### Fixed

- Direct LAN connections work again on macOS ([#3071](https://github.com/getpaseo/paseo/pull/3071))
- Desktop update checks no longer report an error while platform downloads are still publishing ([#3076](https://github.com/getpaseo/paseo/pull/3076))
- Copied lists keep their markers across selection boundaries ([#3055](https://github.com/getpaseo/paseo/pull/3055))
- Switching hosts keeps the active project selected ([#3051](https://github.com/getpaseo/paseo/pull/3051))
- New Workspace keeps project and isolation controls inside the composer ([#3050](https://github.com/getpaseo/paseo/pull/3050))
- Session rename is reachable from the mobile sessions menu ([#2924](https://github.com/getpaseo/paseo/pull/2924) by [@kaspesi](https://github.com/kaspesi))
- Desktop notification sounds play again ([#2582](https://github.com/getpaseo/paseo/pull/2582) by [@gstamp](https://github.com/gstamp))
- Codex slash commands omit disabled skills ([#2759](https://github.com/getpaseo/paseo/pull/2759) by [@jasonhnd](https://github.com/jasonhnd))
- Exact ignored file paths resolve correctly ([#3042](https://github.com/getpaseo/paseo/pull/3042) by [@cleiter](https://github.com/cleiter))
- Claude question notifications summarize the requested input ([#2925](https://github.com/getpaseo/paseo/pull/2925) by [@SihyeonJeon](https://github.com/SihyeonJeon))
- The crash screen stays readable and keeps its retry action reachable ([#3043](https://github.com/getpaseo/paseo/pull/3043))

## 0.3.0 - 2026-08-08

### Added

- New mobile terminal with text selection, copy, paste, and faster rendering ([#1607](https://github.com/getpaseo/paseo/pull/1607), [#2830](https://github.com/getpaseo/paseo/pull/2830))
- Redesigned sidebar with clearer status colours and rows that are quicker to scan ([#2340](https://github.com/getpaseo/paseo/pull/2340) by [@kaspesi](https://github.com/kaspesi), [#2335](https://github.com/getpaseo/paseo/pull/2335), [#2416](https://github.com/getpaseo/paseo/pull/2416) by [@nikuscs](https://github.com/nikuscs), [#2711](https://github.com/getpaseo/paseo/pull/2711))
  - Choose what a sidebar workspace row shows: host, pull request, checks, and scripts
  - Name each host and give it a colour ([#2790](https://github.com/getpaseo/paseo/pull/2790))
- Search your history by workspace, agent, and branch ([#2995](https://github.com/getpaseo/paseo/pull/2995))
- Use Paseo in Korean ([#2895](https://github.com/getpaseo/paseo/pull/2895) by [@himomohi](https://github.com/himomohi), [@Kesta-bos](https://github.com/Kesta-bos))
- Run git and workspace actions from the Command Center ([#2749](https://github.com/getpaseo/paseo/pull/2749))
- Change model, reasoning, mode, plan, and fast from the Command Center ([#2274](https://github.com/getpaseo/paseo/pull/2274) by [@kedrzu](https://github.com/kedrzu))
- Fork an agent while it's running ([#2638](https://github.com/getpaseo/paseo/pull/2638) by [@kaspesi](https://github.com/kaspesi))
- Launch a terminal directly from New Workspace ([#2941](https://github.com/getpaseo/paseo/pull/2941))
- Jump between prompts in a chat ([#2792](https://github.com/getpaseo/paseo/pull/2792))
- Preview HTML files ([#2712](https://github.com/getpaseo/paseo/pull/2712) by [@nicholas-salgueiro-britecore](https://github.com/nicholas-salgueiro-britecore), [@nickmaglowsch](https://github.com/nickmaglowsch))
- See Claude workflows in the subagent track ([#2933](https://github.com/getpaseo/paseo/pull/2933))
- Choose which orchestration skills Paseo installs ([#2680](https://github.com/getpaseo/paseo/pull/2680))
- Approve all ACP tool calls with one setting ([#2752](https://github.com/getpaseo/paseo/pull/2752))
- Add custom HTTP headers to direct host connections ([#2922](https://github.com/getpaseo/paseo/pull/2922))
- Pick a local branch or its origin counterpart as the base for a new worktree ([#2328](https://github.com/getpaseo/paseo/pull/2328) by [@mcowger](https://github.com/mcowger))
- Paste images from the clipboard on mobile ([#2793](https://github.com/getpaseo/paseo/pull/2793))

### Improved

- Provider data is cached in the client for a faster startup
- Recent chats stay live in the background, so switching back shows current messages right away ([#2842](https://github.com/getpaseo/paseo/pull/2842))
- Coming back to a workspace from Settings is faster ([#2791](https://github.com/getpaseo/paseo/pull/2791))
- Workspace Git status stays responsive in large repositories ([#2979](https://github.com/getpaseo/paseo/pull/2979))
- Paseo runs fewer git processes on busy machines ([#2797](https://github.com/getpaseo/paseo/pull/2797))
- Copying part of an assistant response keeps its lists, links, and formatting ([#2808](https://github.com/getpaseo/paseo/pull/2808), [#2930](https://github.com/getpaseo/paseo/pull/2930), [#2935](https://github.com/getpaseo/paseo/pull/2935) by [@cleiter](https://github.com/cleiter))
- See the full conversation from a native Claude subagent ([#2498](https://github.com/getpaseo/paseo/pull/2498) by [@ebg1223](https://github.com/ebg1223), [#2760](https://github.com/getpaseo/paseo/pull/2760))
- OpenCode subagents show their task, type, model, and token usage ([#2909](https://github.com/getpaseo/paseo/pull/2909) by [@BrianAguilarWasco](https://github.com/BrianAguilarWasco))
- Pi delegated tasks show their lifecycle status ([#2891](https://github.com/getpaseo/paseo/pull/2891))
- Claude remembers model and thinking choices for new workspaces ([#2912](https://github.com/getpaseo/paseo/pull/2912))
- OMP context usage updates while a turn is running ([#2503](https://github.com/getpaseo/paseo/pull/2503) by [@theslava](https://github.com/theslava))
- OpenCode reports background activity from its own busy status ([#2696](https://github.com/getpaseo/paseo/pull/2696) by [@desflynn](https://github.com/desflynn))
- Desktop browser tabs keep their state through focus changes and automation ([#2907](https://github.com/getpaseo/paseo/pull/2907))
- New worktrees start from the tracked upstream branch ([#2848](https://github.com/getpaseo/paseo/pull/2848))
- Generated workspace titles describe the task ([#2755](https://github.com/getpaseo/paseo/pull/2755))
- Relay access is opt-in when you pair a device ([#2706](https://github.com/getpaseo/paseo/pull/2706))
- Voice mode releases the audio session when recording and playback stop ([#2866](https://github.com/getpaseo/paseo/pull/2866) by [@kaspesi](https://github.com/kaspesi))
- Workspace suggestions skip Git-ignored data ([#2902](https://github.com/getpaseo/paseo/pull/2902))
- Reconnect messages distinguish daemon restarts from network interruptions ([#2931](https://github.com/getpaseo/paseo/pull/2931))
- The file viewer shows one accurate status when a file changes or is deleted ([#2670](https://github.com/getpaseo/paseo/pull/2670), [#2694](https://github.com/getpaseo/paseo/pull/2694))
- The Nix desktop package is smaller ([#2550](https://github.com/getpaseo/paseo/pull/2550) by [@colonelpanic8](https://github.com/colonelpanic8))
- The Nix desktop app uses the right icon on Linux and macOS ([#2506](https://github.com/getpaseo/paseo/pull/2506), [#2783](https://github.com/getpaseo/paseo/pull/2783) by [@colonelpanic8](https://github.com/colonelpanic8))
- Paseo Desktop builds from the Nix flake on macOS ([#2556](https://github.com/getpaseo/paseo/pull/2556) by [@colonelpanic8](https://github.com/colonelpanic8))

### Fixed

- Pi 0.84 agents no longer crash-loop on every prompt ([#2978](https://github.com/getpaseo/paseo/pull/2978) by [@dundunHa](https://github.com/dundunHa))
- Workspace file watching no longer stalls the daemon ([#2858](https://github.com/getpaseo/paseo/pull/2858))
- Messages no longer duplicate or arrive out of order after a reconnect or resume ([#2789](https://github.com/getpaseo/paseo/pull/2789), [#2718](https://github.com/getpaseo/paseo/pull/2718))
- Git status and diffs pick up changes in nested folders on every desktop OS ([#2775](https://github.com/getpaseo/paseo/pull/2775))
- Claude runtime failures report an error instead of leaving the workspace idle ([#2910](https://github.com/getpaseo/paseo/pull/2910) by [@nickmaglowsch](https://github.com/nickmaglowsch))
- Claude replay no longer leaves stale running subagents ([#2876](https://github.com/getpaseo/paseo/pull/2876) by [@cleiter](https://github.com/cleiter))
- The Fast toggle appears for Claude Opus 5 ([#2939](https://github.com/getpaseo/paseo/pull/2939) by [@cleiter](https://github.com/cleiter))
- Agents stop with an error when their provider process exits ([#2757](https://github.com/getpaseo/paseo/pull/2757))
- Cancelling an OpenCode turn no longer breaks the next one ([#2662](https://github.com/getpaseo/paseo/pull/2662))
- ACP permission prompts no longer disappear mid-turn ([#2762](https://github.com/getpaseo/paseo/pull/2762))
- A workspace no longer looks idle while its native subagents run ([#2777](https://github.com/getpaseo/paseo/pull/2777))
- Terminal activity stops after an interrupted turn ([#2942](https://github.com/getpaseo/paseo/pull/2942))
- Windows terminals handle deferred startup failures without crashing
- Recreated workspace folders no longer remain incorrectly archived ([#2987](https://github.com/getpaseo/paseo/pull/2987))
- Restoring a merged workspace no longer leaves it inactive ([#2714](https://github.com/getpaseo/paseo/pull/2714))
- Switching workspaces no longer scrolls a chat away from where you were reading ([#2838](https://github.com/getpaseo/paseo/pull/2838))
- Images stay anchored while a conversation reloads
- Swipe and drag gestures work in the mobile sidebar ([#2709](https://github.com/getpaseo/paseo/pull/2709))
- Dictated prompts no longer disappear when you submit them ([#2745](https://github.com/getpaseo/paseo/pull/2745))
- The composer stays above the keyboard on Android
- Typing with an IME on mobile no longer loses composed text
- The composer toolbar no longer flickers when switching tabs ([#2937](https://github.com/getpaseo/paseo/pull/2937))
- Your selected project stays selected when you switch hosts ([#2700](https://github.com/getpaseo/paseo/pull/2700))
- Host connection choices stay selected through Settings and desktop refreshes ([#2905](https://github.com/getpaseo/paseo/pull/2905))
- The pull request panel updates after you switch branches ([#2699](https://github.com/getpaseo/paseo/pull/2699))
- New Workspace shows its isolation controls right away ([#2702](https://github.com/getpaseo/paseo/pull/2702))
- Sidebar shortcuts leave focus mode ([#2717](https://github.com/getpaseo/paseo/pull/2717))
- Agents started by the NixOS service no longer run in production mode ([#2697](https://github.com/getpaseo/paseo/pull/2697) by [@shin-sakata](https://github.com/shin-sakata))

## 0.2.5 - 2026-07-30

### Fixed

- Fixed the Linux Debian package ([#2654](https://github.com/getpaseo/paseo/pull/2654) by [@Neumannzc](https://github.com/Neumannzc))

## 0.2.4 - 2026-07-30

### Added

- Set an agent's thinking level from the CLI ([#2533](https://github.com/getpaseo/paseo/pull/2533))
- Switch projects while creating a workspace with ⌘P / Ctrl+P ([#2110](https://github.com/getpaseo/paseo/pull/2110) by [@turtleDev](https://github.com/turtleDev))
- Open a project or workspace folder from the sidebar ([#2491](https://github.com/getpaseo/paseo/pull/2491) by [@PTK030](https://github.com/PTK030))
- Flick up on the chat to dismiss the keyboard ([#2417](https://github.com/getpaseo/paseo/pull/2417) by [@nllptrx](https://github.com/nllptrx))
- Custom providers can read the agent's working directory ([#2563](https://github.com/getpaseo/paseo/pull/2563))

### Fixed

- The same repository added on more than one machine appears as one project in the sidebar ([#2565](https://github.com/getpaseo/paseo/pull/2565))
- Idle agents keep their background work instead of shutting down when unused ([#2590](https://github.com/getpaseo/paseo/pull/2590))
- Desktop no longer crashes at startup while restoring your file tree ([#2595](https://github.com/getpaseo/paseo/pull/2595))
- Plan approval only shows the latest proposal ([#2534](https://github.com/getpaseo/paseo/pull/2534))
- Opus 5 appears once in the model list, with its full 1M context ([#2497](https://github.com/getpaseo/paseo/pull/2497))
- The context meter no longer blanks out partway through a conversation ([#2494](https://github.com/getpaseo/paseo/pull/2494) by [@theslava](https://github.com/theslava))
- A very large working diff no longer drops your session ([#2488](https://github.com/getpaseo/paseo/pull/2488) by [@nikuscs](https://github.com/nikuscs))
- Interrupting Pi no longer surfaces a stream error ([#2311](https://github.com/getpaseo/paseo/pull/2311) by [@mcowger](https://github.com/mcowger))
- Grok usage shows again in Settings ([#2353](https://github.com/getpaseo/paseo/pull/2353) by [@jasonhnd](https://github.com/jasonhnd))
- OMP models that report no context window now load ([#2406](https://github.com/getpaseo/paseo/pull/2406) by [@astartsky](https://github.com/astartsky))
- Paseo's own tools are available directly in OMP ([#2418](https://github.com/getpaseo/paseo/pull/2418) by [@perezd](https://github.com/perezd))
- Codex finds the skills defined in your project ([#2423](https://github.com/getpaseo/paseo/pull/2423) by [@dwyanewang](https://github.com/dwyanewang))
- Pull request comments containing HTML render correctly ([#2432](https://github.com/getpaseo/paseo/pull/2432) by [@mcowger](https://github.com/mcowger))
- Self-hosted forge links keep their port ([#2478](https://github.com/getpaseo/paseo/pull/2478) by [@muzhi1991](https://github.com/muzhi1991))
- The Linux AppImage launches when opened from your desktop ([#2439](https://github.com/getpaseo/paseo/pull/2439) by [@stonegray](https://github.com/stonegray))
- Repository search works with older versions of the GitHub CLI ([#2611](https://github.com/getpaseo/paseo/pull/2611))

## 0.2.3 - 2026-07-27

### Added

- Manage workspace scripts from the CLI and agent MCP tools ([#1992](https://github.com/getpaseo/paseo/pull/1992) by [@mcowger](https://github.com/mcowger))
- Copy terminal IDs from terminal tab menus ([#2371](https://github.com/getpaseo/paseo/pull/2371))
- Long Markdown lines wrap by default in the file editor ([#2459](https://github.com/getpaseo/paseo/pull/2459))

### Improved

- Desktop stops its managed daemon when you quit unless “Keep daemon running after quit” is enabled ([#2454](https://github.com/getpaseo/paseo/pull/2454))
- Remote terminal and file traffic uses less bandwidth over encrypted connections ([#2480](https://github.com/getpaseo/paseo/pull/2480))
- Workspace search now shows and matches project names ([#2345](https://github.com/getpaseo/paseo/pull/2345) by [@cleiter](https://github.com/cleiter))
- Claude usage shows model-specific weekly limits ([#2303](https://github.com/getpaseo/paseo/pull/2303) by [@cleiter](https://github.com/cleiter))
- OMP models show only the thinking levels they support ([#2171](https://github.com/getpaseo/paseo/pull/2171) by [@bendavid](https://github.com/bendavid))

### Fixed

- Image uploads preserve the correct image format ([#2380](https://github.com/getpaseo/paseo/pull/2380))
- Large file views no longer disconnect the session ([#2482](https://github.com/getpaseo/paseo/pull/2482))
- Reaching the top of a chat loads the complete older history ([#2481](https://github.com/getpaseo/paseo/pull/2481))
- Parent agents stay available while child agents are working ([#2458](https://github.com/getpaseo/paseo/pull/2458))
- Stale client connections no longer exhaust daemon memory ([#2169](https://github.com/getpaseo/paseo/pull/2169))
- Pin and unpin shortcuts work when sidebar sections are collapsed ([#2299](https://github.com/getpaseo/paseo/pull/2299) by [@cleiter](https://github.com/cleiter))
- `Shift+Tab` no longer changes a background agent’s permission mode ([#1848](https://github.com/getpaseo/paseo/pull/1848) by [@cleiter](https://github.com/cleiter))
- Proxied services preserve ports in redirects ([#2288](https://github.com/getpaseo/paseo/pull/2288) by [@cleiter](https://github.com/cleiter))
- Provider settings open correctly above the model selector ([#2476](https://github.com/getpaseo/paseo/pull/2476))
- Clicking the file editor correctly focuses its pane ([#2457](https://github.com/getpaseo/paseo/pull/2457))

## 0.2.2 - 2026-07-25

### Fixed

- Claude 5 models now use the correct context windows.

## 0.2.1 - 2026-07-24

### Added

- Claude Opus 5 is available

## 0.2.0 - 2026-07-24

### Added

- Work with pull requests and merge requests from GitLab, Gitea, Forgejo, and Codeberg ([#1913](https://github.com/getpaseo/paseo/pull/1913) by [@nllptrx](https://github.com/nllptrx))
- Edit files directly in the web and desktop apps ([#2270](https://github.com/getpaseo/paseo/pull/2270), [#2309](https://github.com/getpaseo/paseo/pull/2309), [#2277](https://github.com/getpaseo/paseo/pull/2277), [#2382](https://github.com/getpaseo/paseo/pull/2382) by [@dwyanewang](https://github.com/dwyanewang))
- Oh My Pi (OMP) as a native agent provider ([#2067](https://github.com/getpaseo/paseo/pull/2067) by [@ebg1223](https://github.com/ebg1223))
- Open the complete Changes view as a workspace tab ([#2298](https://github.com/getpaseo/paseo/pull/2298) by [@nikuscs](https://github.com/nikuscs))
- Add files to chat directly from Files and Changes ([#2275](https://github.com/getpaseo/paseo/pull/2275) by [@nikuscs](https://github.com/nikuscs))
- Browse workspace commit history and open individual commit diffs from Changes ([#1534](https://github.com/getpaseo/paseo/pull/1534), [#2146](https://github.com/getpaseo/paseo/pull/2146), [#2312](https://github.com/getpaseo/paseo/pull/2312) by [@adradr](https://github.com/adradr))
- Switch models from the Command Center for active agents and new drafts ([#2147](https://github.com/getpaseo/paseo/pull/2147) by [@kedrzu](https://github.com/kedrzu))
- Open existing agents from Paseo links or the CLI ([#2324](https://github.com/getpaseo/paseo/pull/2324))
- Configure workspace service ports with a fixed range or external allocator ([#2165](https://github.com/getpaseo/paseo/pull/2165) by [@mcowger](https://github.com/mcowger))
- Search keyboard shortcuts by action, note, or key combination ([#2160](https://github.com/getpaseo/paseo/pull/2160))
- Turn thinking off for supported Claude models ([#2257](https://github.com/getpaseo/paseo/pull/2257))
- Allow Pi's Max thinking level ([#2267](https://github.com/getpaseo/paseo/pull/2267) by [@ByteTrue](https://github.com/ByteTrue))
- Open workspace files in more installed editors and file managers ([#2119](https://github.com/getpaseo/paseo/pull/2119))
- Remove individual custom providers from Settings ([#1951](https://github.com/getpaseo/paseo/pull/1951))

### Improved

- Improved model selection on mobile ([#2361](https://github.com/getpaseo/paseo/pull/2361))
- Selector popovers stay readable on iPad ([#2360](https://github.com/getpaseo/paseo/pull/2360) by [@yzim](https://github.com/yzim))
- Projects, workspaces and chat syncing is more efficient ([#2028](https://github.com/getpaseo/paseo/pull/2028), [#2185](https://github.com/getpaseo/paseo/pull/2185), [#2196](https://github.com/getpaseo/paseo/pull/2196), [#2206](https://github.com/getpaseo/paseo/pull/2206), [#2259](https://github.com/getpaseo/paseo/pull/2259), [#2263](https://github.com/getpaseo/paseo/pull/2263))
- CLI and MCP tools manage workspaces, agents, and schedules more consistently ([#2186](https://github.com/getpaseo/paseo/pull/2186))
- Pasted PR/MR links in the composer become auto-selected as a checkout option ([#2290](https://github.com/getpaseo/paseo/pull/2290))
- Make project creation more explicit ([#2098](https://github.com/getpaseo/paseo/pull/2098), [#2187](https://github.com/getpaseo/paseo/pull/2187))
- Idle agents release processes automatically and resume when needed ([#2203](https://github.com/getpaseo/paseo/pull/2203), [#2209](https://github.com/getpaseo/paseo/pull/2209))
- New Claude and Codex agents default to safer automatic approval modes when supported ([#2213](https://github.com/getpaseo/paseo/pull/2213))
- Permission and thinking changes made during a turn now show when they take effect ([#2201](https://github.com/getpaseo/paseo/pull/2201))
- Usage bars now warn as provider limits approach ([#2322](https://github.com/getpaseo/paseo/pull/2322) by [@cleiter](https://github.com/cleiter))
- Workspace focus mode stays confined to the active workspace with a visible exit control ([#2151](https://github.com/getpaseo/paseo/pull/2151))
- Desktop installs the newest available update instead of a cached older release ([#2149](https://github.com/getpaseo/paseo/pull/2149))
- Remote daemon update failures now show specific recovery steps ([#2120](https://github.com/getpaseo/paseo/pull/2120))
- Agent history errors now appear immediately instead of after a timeout ([#2124](https://github.com/getpaseo/paseo/pull/2124))

### Fixed

- Terminal pairing QR codes remain scannable in narrow terminals ([#2381](https://github.com/getpaseo/paseo/pull/2381))
- Workspace creation stays responsive even with many active or archived workspaces ([#2355](https://github.com/getpaseo/paseo/pull/2355), [#2379](https://github.com/getpaseo/paseo/pull/2379))
- Failed agent starts no longer leave provider processes running ([#2348](https://github.com/getpaseo/paseo/pull/2348) by [@dwyanewang](https://github.com/dwyanewang))
- Completed OpenCode turns stay idle when late metadata updates arrive ([#2336](https://github.com/getpaseo/paseo/pull/2336) by [@mcowger](https://github.com/mcowger))
- ACP image prompts no longer appear twice ([#2363](https://github.com/getpaseo/paseo/pull/2363))
- Web chats stay pinned to the latest message at non-default browser zoom ([#2368](https://github.com/getpaseo/paseo/pull/2368))
- Grouped tool-call loading animations display correctly ([#2369](https://github.com/getpaseo/paseo/pull/2369))
- Notifications now open the correct workspace and agent ([#2331](https://github.com/getpaseo/paseo/pull/2331))
- Archived agents can be restored directly from History ([#2316](https://github.com/getpaseo/paseo/pull/2316))
- CLI agent runs stay in the current workspace unless a new workspace is requested ([#2315](https://github.com/getpaseo/paseo/pull/2315))
- Reused branches no longer attach an unrelated merged or closed pull request ([#2172](https://github.com/getpaseo/paseo/pull/2172) by [@nllptrx](https://github.com/nllptrx))
- Pi compaction waits for long summaries instead of reporting a false timeout ([#2181](https://github.com/getpaseo/paseo/pull/2181) by [@jasonhnd](https://github.com/jasonhnd))
- Pi chats keep new messages aligned with the correct history after an idle agent resumes ([#2313](https://github.com/getpaseo/paseo/pull/2313))
- OpenCode follow-ups triggered by completed background work now remain visible ([#2258](https://github.com/getpaseo/paseo/pull/2258))
- Codex no longer shows the parent agent as a phantom subagent ([#2214](https://github.com/getpaseo/paseo/pull/2214))
- Oh My Pi background notices appear as task notifications instead of raw system text ([#2218](https://github.com/getpaseo/paseo/pull/2218) by [@ebg1223](https://github.com/ebg1223))
- Local dictation now works in Nix-packaged installations ([#1587](https://github.com/getpaseo/paseo/pull/1587) by [@yhori991](https://github.com/yhori991))
- The composer remains visible after submitting dictated text and returning to the app ([#2194](https://github.com/getpaseo/paseo/pull/2194))
- Desktop's dictation shortcut remains responsive after finishing a recording ([#2268](https://github.com/getpaseo/paseo/pull/2268))
- Projects can be renamed before their first workspace ([#2252](https://github.com/getpaseo/paseo/pull/2252) by [@albertodeago](https://github.com/albertodeago))
- Settings keep showing a connected remote host when the local daemon is stopped ([#1749](https://github.com/getpaseo/paseo/pull/1749) by [@dwyanewang](https://github.com/dwyanewang))
- Pinned workspaces no longer disappear briefly when reopening the compact sidebar ([#2210](https://github.com/getpaseo/paseo/pull/2210))
- Terminal panes no longer remain at 80x24 after focus or visibility changes ([#2059](https://github.com/getpaseo/paseo/pull/2059), [#2154](https://github.com/getpaseo/paseo/pull/2154) by [@cleiter](https://github.com/cleiter))
- Sign-in popups in the desktop browser now complete successfully ([#2137](https://github.com/getpaseo/paseo/pull/2137))
- Browser typing and shortcuts no longer submit the active Paseo prompt ([#1982](https://github.com/getpaseo/paseo/pull/1982))
- Agent browser tabs remain controllable after switching workspaces ([#2156](https://github.com/getpaseo/paseo/pull/2156))
- Archived workspaces now show the correct Unarchive or Restore action ([#2002](https://github.com/getpaseo/paseo/pull/2002))
- Archived sessions can be reimported into the current workspace ([#2123](https://github.com/getpaseo/paseo/pull/2123), [#2265](https://github.com/getpaseo/paseo/pull/2265) by [@nikuscs](https://github.com/nikuscs))
- Browser shortcuts no longer appear where browser tabs are unavailable ([#2116](https://github.com/getpaseo/paseo/pull/2116) by [@jasonhnd](https://github.com/jasonhnd))

## 0.1.110 - 2026-07-16

### Fixed

- Kimi and other ACP agents now stay marked as running while a response is actively streaming ([#2148](https://github.com/getpaseo/paseo/pull/2148))

## 0.1.109 - 2026-07-16

> **Important update notice**
>
> If you installed Paseo Desktop 0.1.108, you need to [download and reinstall Paseo manually](https://paseo.sh/download) to get this fix. The bug in 0.1.108 prevents its automatic updater from installing 0.1.109. Users on 0.1.107 or earlier can update normally.

### Fixed

- Paseo Desktop no longer gets stuck connecting or loses native window controls after updating ([#2111](https://github.com/getpaseo/paseo/pull/2111) by [@cleiter](https://github.com/cleiter))

## 0.1.108 - 2026-07-16

### Added

- Create a new project folder or clone a GitHub repository from Add Project ([#1331](https://github.com/getpaseo/paseo/pull/1331), [#2045](https://github.com/getpaseo/paseo/pull/2045), [#2097](https://github.com/getpaseo/paseo/pull/2097) by [@mcowger](https://github.com/mcowger))
- Search for and open workspaces from the search menu ([#2096](https://github.com/getpaseo/paseo/pull/2096))
- Pin workspaces to the top of the sidebar ([#1981](https://github.com/getpaseo/paseo/pull/1981) by [@half144](https://github.com/half144))
- Summarize tool calls in a single collapsed item with a new appearance setting ([#2031](https://github.com/getpaseo/paseo/pull/2031), [#2069](https://github.com/getpaseo/paseo/pull/2069), [#2090](https://github.com/getpaseo/paseo/pull/2090) by [@mcowger](https://github.com/mcowger))
- Save browser cookies and site data across tabs and restarts ([#2089](https://github.com/getpaseo/paseo/pull/2089))
- Claude and Codex subagents now show their actual names, with a new option to archive finished Claude Code, Codex, and OpenCode subagents ([#2073](https://github.com/getpaseo/paseo/pull/2073))
- Fork chats from failed turns ([#2063](https://github.com/getpaseo/paseo/pull/2063))

### Improved

- Permission modes have clearer icons ([#1980](https://github.com/getpaseo/paseo/pull/1980) by [@cleiter](https://github.com/cleiter))
- Desktop stays usable in narrower windows ([#1983](https://github.com/getpaseo/paseo/pull/1983))
- Sidebar controls stay in place when desktop panels open and close ([#2078](https://github.com/getpaseo/paseo/pull/2078))
- Typing in long drafts is smoother ([#2086](https://github.com/getpaseo/paseo/pull/2086))
- Codex terminal commands always appear in chat, even when they have no output ([#2037](https://github.com/getpaseo/paseo/pull/2037))

### Fixed

- New Workspace keeps your prompt and attachments when you switch projects or hosts ([#2030](https://github.com/getpaseo/paseo/pull/2030), [#2036](https://github.com/getpaseo/paseo/pull/2036))
- OpenCode sessions close without crashing Paseo ([#2027](https://github.com/getpaseo/paseo/pull/2027) by [@mcowger](https://github.com/mcowger))
- Pi slash commands no longer leave chats stuck as running ([#2066](https://github.com/getpaseo/paseo/pull/2066) by [@ebg1223](https://github.com/ebg1223))
- Background-agent updates now appear after the main reply ([#2058](https://github.com/getpaseo/paseo/pull/2058) by [@1254087415](https://github.com/1254087415))
- Codex subagents no longer disappear from the Subagents track ([#2068](https://github.com/getpaseo/paseo/pull/2068))
- Forked chats open ready to edit in their new tab ([#2038](https://github.com/getpaseo/paseo/pull/2038))
- Paseo Desktop opens normally after an interrupted shutdown ([#1962](https://github.com/getpaseo/paseo/pull/1962))
- Keyboard shortcuts now work with `-`, `=`, `;`, and `'` ([#2047](https://github.com/getpaseo/paseo/pull/2047) by [@OnCloud125252](https://github.com/OnCloud125252))
- Codebuddy Code models now appear in the model picker ([#1979](https://github.com/getpaseo/paseo/pull/1979) by [@park0er](https://github.com/park0er))
- Workspace search now includes OpenCode commands and workflows ([#2049](https://github.com/getpaseo/paseo/pull/2049))
- Nix installations now include the Paseo web app ([#1978](https://github.com/getpaseo/paseo/pull/1978) by [@liamdiprose](https://github.com/liamdiprose))

## 0.1.107 - 2026-07-13

### Added

- Inspect provider-created subagents and their live conversations from the Subagents track ([#2013](https://github.com/getpaseo/paseo/pull/2013) by [@omercnet](https://github.com/omercnet))
- Fork chats with every supported agent provider ([#2022](https://github.com/getpaseo/paseo/pull/2022))

### Improved

- Add projects directly from New Workspace when none are configured ([#2026](https://github.com/getpaseo/paseo/pull/2026))
- New terminals open at the correct size immediately ([#2023](https://github.com/getpaseo/paseo/pull/2023) by [@cleiter](https://github.com/cleiter))
- Sidebar footer actions now explain themselves with tooltips ([#2025](https://github.com/getpaseo/paseo/pull/2025))
- Codex shell tool calls show only the command being run ([#2029](https://github.com/getpaseo/paseo/pull/2029))
- Custom ACP providers keep file and terminal work in the agent environment by default ([#2024](https://github.com/getpaseo/paseo/pull/2024))
- ACP provider catalog updated to the latest registry versions

### Fixed

- Large tables no longer make iOS chats unresponsive
- Chat controls remain clickable near the scroll-to-bottom button ([#2007](https://github.com/getpaseo/paseo/pull/2007))
- Oversized tool output no longer slows or floods chat timelines ([#2020](https://github.com/getpaseo/paseo/pull/2020))
- Cross-provider subagents can use providers without mode settings ([#2000](https://github.com/getpaseo/paseo/pull/2000) by [@githubbzxs](https://github.com/githubbzxs))
- Pi's internal metadata tasks no longer clutter normal session history ([#1999](https://github.com/getpaseo/paseo/pull/1999) by [@githubbzxs](https://github.com/githubbzxs))
- Pi chats remain usable after canceling extension commands ([#2019](https://github.com/getpaseo/paseo/pull/2019))

## 0.1.106 - 2026-07-12

### Added

- Approve Codex MCP permission requests in Paseo ([#2001](https://github.com/getpaseo/paseo/pull/2001))

### Improved

- ACP provider catalog updated to the latest registry versions

### Fixed

- Reduced mobile chat freezes and blank screens when switching workspaces while agents are streaming ([#1989](https://github.com/getpaseo/paseo/pull/1989))
- OpenCode sessions start reliably instead of occasionally losing the first turn ([#2015](https://github.com/getpaseo/paseo/pull/2015) by [@mcowger](https://github.com/mcowger))
- Switching between workspaces no longer flashes a white screen
- Pi keeps your existing MCP tools and settings when Paseo adds its own ([#1990](https://github.com/getpaseo/paseo/pull/1990) by [@mcowger](https://github.com/mcowger))

## 0.1.105 - 2026-07-10

### Added

- Browse changed files as a collapsible folder tree or flat list ([#1918](https://github.com/getpaseo/paseo/pull/1918), [#1945](https://github.com/getpaseo/paseo/pull/1945) by [@cleiter](https://github.com/cleiter))
- Always expand agent reasoning with a new appearance setting ([#1943](https://github.com/getpaseo/paseo/pull/1943) by [@mcowger](https://github.com/mcowger))

### Improved

- Project picker finds folders with fuzzy search and native desktop browsing ([#1968](https://github.com/getpaseo/paseo/pull/1968))
- Large workspace sidebars stay responsive ([#1966](https://github.com/getpaseo/paseo/pull/1966))
- Generated workspace names and Git text can use MiniMax M3 ([#1955](https://github.com/getpaseo/paseo/pull/1955) by [@octo-patch](https://github.com/octo-patch))
- Cursor now exposes thinking and fast mode ([#1952](https://github.com/getpaseo/paseo/pull/1952))

### Fixed

- Codex stays active and streams correctly while subagents run ([#1967](https://github.com/getpaseo/paseo/pull/1967))
- Android audio interruptions no longer crash voice mode or leave dictation stuck ([#1941](https://github.com/getpaseo/paseo/pull/1941))
- Mobile sidebars stay in sync and retain swipe-to-open gestures ([#1953](https://github.com/getpaseo/paseo/pull/1953), [#1976](https://github.com/getpaseo/paseo/pull/1976))
- Pi text-only models accept image prompts without breaking the session ([#1960](https://github.com/getpaseo/paseo/pull/1960))
- App render failures show a retryable recovery screen instead of a blank screen ([#1924](https://github.com/getpaseo/paseo/pull/1924))
- Pi context usage remains visible with older Oh My Pi versions ([#1886](https://github.com/getpaseo/paseo/pull/1886) by [@theslava](https://github.com/theslava))
- Provider usage popovers no longer error when opened and closed quickly ([#1885](https://github.com/getpaseo/paseo/pull/1885) by [@theslava](https://github.com/theslava))
- Mobile workspace menus hide desktop-only shortcut badges ([#1964](https://github.com/getpaseo/paseo/pull/1964))

## 0.1.104 - 2026-07-08

### Added

- Agents can drive the in-app browser with page snapshots, trusted input, dialogs, and tab controls ([#1881](https://github.com/getpaseo/paseo/pull/1881))
- Inspect, annotate, and send page elements from a browser tab to the agent ([#1708](https://github.com/getpaseo/paseo/pull/1708) by [@huiliaoning](https://github.com/huiliaoning))
- Schedules screen to create and manage recurring agents ([#1246](https://github.com/getpaseo/paseo/pull/1246))
- Open a project from anywhere with Cmd+O ([#1849](https://github.com/getpaseo/paseo/pull/1849))
- Agents can rename workspaces after they understand the task ([#1876](https://github.com/getpaseo/paseo/pull/1876))
- Claude Ultra Code is available for supported Claude models ([#1872](https://github.com/getpaseo/paseo/pull/1872))
- ByteDance TRAE CLI available as an agent provider ([#1831](https://github.com/getpaseo/paseo/pull/1831), [#1896](https://github.com/getpaseo/paseo/pull/1896) by [@park0er](https://github.com/park0er))

### Improved

- Manage the built-in daemon from one place in desktop settings ([#1938](https://github.com/getpaseo/paseo/pull/1938))
- Scheduled and loop runs each get their own workspace in the sidebar ([#1909](https://github.com/getpaseo/paseo/pull/1909), [#1934](https://github.com/getpaseo/paseo/pull/1934))
- Large provider and model refreshes load faster in the app ([#1895](https://github.com/getpaseo/paseo/pull/1895))
- Workspaces created by agents now get readable generated names ([#1887](https://github.com/getpaseo/paseo/pull/1887))
- Browser tabs opened by agents stay in the background until you switch to them ([#1875](https://github.com/getpaseo/paseo/pull/1875))
- Clearer cards when an agent asks a question ([#1643](https://github.com/getpaseo/paseo/pull/1643) by [@cleiter](https://github.com/cleiter))
- Diagnostic reports include desktop app logs ([#1914](https://github.com/getpaseo/paseo/pull/1914))
- Paseo's built-in tools take less context ([#1939](https://github.com/getpaseo/paseo/pull/1939))

### Fixed

- Renamed hosts keep their name after reconnecting ([#1940](https://github.com/getpaseo/paseo/pull/1940))
- Desktop finds your installed CLIs even when your shell is slow to start ([#1916](https://github.com/getpaseo/paseo/pull/1916))
- Restarting the daemon from desktop settings works reliably ([#1915](https://github.com/getpaseo/paseo/pull/1915))
- Restarting the daemon from the bundled CLI keeps it managed by the desktop app ([#1919](https://github.com/getpaseo/paseo/pull/1919))
- Web UI loads when the daemon is started from the bundled CLI ([#1899](https://github.com/getpaseo/paseo/pull/1899) by [@yzim](https://github.com/yzim))
- Worktree setup scripts keep your PATH ([#1908](https://github.com/getpaseo/paseo/pull/1908))
- Docker images keep running during provider cleanup and diagnostics ([#1877](https://github.com/getpaseo/paseo/pull/1877))
- New Workspace drafts survive archiving a workspace ([#1838](https://github.com/getpaseo/paseo/pull/1838))
- Composer autocomplete stays open after switching screens ([#1851](https://github.com/getpaseo/paseo/pull/1851))
- Claude usage appears when a quota window has no scheduled reset ([#1855](https://github.com/getpaseo/paseo/pull/1855))
- New workspace action shows for non-git projects in the sidebar ([#1857](https://github.com/getpaseo/paseo/pull/1857) by [@cleiter](https://github.com/cleiter))

## 0.1.103 - 2026-07-01

### Added

- Claude Sonnet 5 is available in the Claude model picker ([#1850](https://github.com/getpaseo/paseo/pull/1850))

## 0.1.102 - 2026-06-30

### Added

- Fork chats into a new tab or new worktree ([#1788](https://github.com/getpaseo/paseo/pull/1788))
- See workspaces from all connected hosts ([#1538](https://github.com/getpaseo/paseo/pull/1538), [#1775](https://github.com/getpaseo/paseo/pull/1775), [#1825](https://github.com/getpaseo/paseo/pull/1825))
- Daemon can now serve the web UI ([#1635](https://github.com/getpaseo/paseo/pull/1635), [#1739](https://github.com/getpaseo/paseo/pull/1739))
- Run Paseo from an official Docker image ([#1740](https://github.com/getpaseo/paseo/pull/1740) by [@Herbrant](https://github.com/Herbrant))
- Update a daemon remotely from the app ([#1513](https://github.com/getpaseo/paseo/pull/1513) by [@thedavidweng](https://github.com/thedavidweng))
- Configure separate OpenAI endpoints for speech-to-text and text-to-speech ([#1823](https://github.com/getpaseo/paseo/pull/1823))
- Drop files into any composer ([#1750](https://github.com/getpaseo/paseo/pull/1750), [#1801](https://github.com/getpaseo/paseo/pull/1801))
- Show MiniMax usage in quota views ([#1662](https://github.com/getpaseo/paseo/pull/1662) by [@ilteoood](https://github.com/ilteoood))
- Highlight C# code blocks ([#1651](https://github.com/getpaseo/paseo/pull/1651) by [@dev693](https://github.com/dev693))

### Improved

- New Workspace opens from anywhere ([#1746](https://github.com/getpaseo/paseo/pull/1746), [#1806](https://github.com/getpaseo/paseo/pull/1806))
- Project search shows loading progress ([#1762](https://github.com/getpaseo/paseo/pull/1762))
- Desktop update checks show clearer status ([#1808](https://github.com/getpaseo/paseo/pull/1808), [#1815](https://github.com/getpaseo/paseo/pull/1815))
- Slow remote hosts time out less aggressively ([#1789](https://github.com/getpaseo/paseo/pull/1789))
- Pi waits longer for extension results ([#1732](https://github.com/getpaseo/paseo/pull/1732) by [@theslava](https://github.com/theslava))
- Open file tabs refresh when you revisit them ([#1699](https://github.com/getpaseo/paseo/pull/1699) by [@cleiter](https://github.com/cleiter))
- Web terminals scroll more smoothly ([#1622](https://github.com/getpaseo/paseo/pull/1622) by [@TommyLike](https://github.com/TommyLike))

### Fixed

- Freshly added projects can be edited without restarting ([#1761](https://github.com/getpaseo/paseo/pull/1761) by [@huiliaoning](https://github.com/huiliaoning))
- Large repos open more reliably ([#1620](https://github.com/getpaseo/paseo/pull/1620) by [@jms830](https://github.com/jms830))
- Mobile restores the saved workspace on launch ([#1777](https://github.com/getpaseo/paseo/pull/1777))
- Agent prompts no longer rename workspaces ([#1779](https://github.com/getpaseo/paseo/pull/1779))
- Chat stays put when delayed history arrives ([#1776](https://github.com/getpaseo/paseo/pull/1776))
- Streamed chat images stay in order ([#1805](https://github.com/getpaseo/paseo/pull/1805))
- Chat actions stay below tool output ([#1827](https://github.com/getpaseo/paseo/pull/1827))
- Claude subagent narration stays out of chat ([#1807](https://github.com/getpaseo/paseo/pull/1807))
- Kiro slash commands and skills appear in Paseo ([#1792](https://github.com/getpaseo/paseo/pull/1792) by [@park0er](https://github.com/park0er))
- Agent lists survive stale project records ([#1812](https://github.com/getpaseo/paseo/pull/1812))
- Windows image previews handle drive-letter paths ([#1811](https://github.com/getpaseo/paseo/pull/1811))
- OpenCode closes cleanly on Windows ([#1771](https://github.com/getpaseo/paseo/pull/1771) by [@agamotto](https://github.com/agamotto))
- Desktop file uploads keep their extensions ([#1741](https://github.com/getpaseo/paseo/pull/1741))
- Claude Code cleanup kills child processes ([#1540](https://github.com/getpaseo/paseo/pull/1540) by [@TommyLike](https://github.com/TommyLike))
- OpenCode no longer indexes your home directory ([#1704](https://github.com/getpaseo/paseo/pull/1704) by [@rex-chang](https://github.com/rex-chang))
- Packaged macOS CLI daemon no longer shows extra Dock icons ([#1759](https://github.com/getpaseo/paseo/pull/1759) by [@yzim](https://github.com/yzim))
- `paseo daemon status` works without loading agents ([#1810](https://github.com/getpaseo/paseo/pull/1810))
- PR worktrees show pushed state correctly ([#1804](https://github.com/getpaseo/paseo/pull/1804))

## 0.1.101 - 2026-06-26

### Added

- Copy a troubleshooting report from Settings when support needs host, daemon, provider, and log details ([#1728](https://github.com/getpaseo/paseo/pull/1728))
- Claude image tool results now render as images in chat ([#1717](https://github.com/getpaseo/paseo/pull/1717))
- Added Japanese ([#1694](https://github.com/getpaseo/paseo/pull/1694) by [@sysCat64](https://github.com/sysCat64))
- Added Brazilian Portuguese ([#1653](https://github.com/getpaseo/paseo/pull/1653) by [@Alcimerio](https://github.com/Alcimerio))

### Improved

- Provider diagnostics stay useful even when model discovery is slow ([#1724](https://github.com/getpaseo/paseo/pull/1724))
- Slow provider requests no longer make the app look disconnected ([#1723](https://github.com/getpaseo/paseo/pull/1723))
- Worktrees linked to differently named tracked branches find their PRs correctly ([#1718](https://github.com/getpaseo/paseo/pull/1718))
- Workspaces started from slash-command prompts get clearer names ([#1709](https://github.com/getpaseo/paseo/pull/1709))
- ACP provider catalog updated to the latest registry versions

### Fixed

- Pi no longer creates empty sessions while loading new-agent options ([#1727](https://github.com/getpaseo/paseo/pull/1727))
- Windows daemon status finds the daemon process more reliably ([#1725](https://github.com/getpaseo/paseo/pull/1725))
- OpenAI voice credentials no longer affect other OpenAI-backed tools
- Provider model lists no longer disappear during refresh

## 0.1.100 - 2026-06-24

### Added

- Cycle agent modes with Shift+Tab
- Select a custom Copilot agent when starting or mid-session ([#1700](https://github.com/getpaseo/paseo/pull/1700))

### Improved

- ACP provider catalog updated to the latest registry versions

### Fixed

- Claude no longer sends an extra API request after each message ([#1701](https://github.com/getpaseo/paseo/pull/1701))
- OpenCode no longer leaves stray background servers running after sessions end ([#1697](https://github.com/getpaseo/paseo/pull/1697))
- Slash commands and skills now load in OMP agents ([#1698](https://github.com/getpaseo/paseo/pull/1698))

## 0.1.99 - 2026-06-23

### Improved

- The PR panel now has a refresh button and clearer loading states ([#1664](https://github.com/getpaseo/paseo/pull/1664))
- Provider diagnostics and model lists now stay in sync ([#1660](https://github.com/getpaseo/paseo/pull/1660))

### Fixed

- ACP providers like Grok no longer show duplicate user messages
- Saved composer modes no longer reset while provider data is loading ([#1658](https://github.com/getpaseo/paseo/pull/1658))
- The right sidebar no longer gets stuck on mobile ([#1661](https://github.com/getpaseo/paseo/pull/1661))

## 0.1.98 - 2026-06-21

### Added

- See plan usage in-app for Claude, Codex, Copilot, Cursor, Z.AI, Grok, and Kimi ([#1278](https://github.com/getpaseo/paseo/pull/1278) by [@ABorakati](https://github.com/ABorakati))
- Added Ultracode for Claude ([#1625](https://github.com/getpaseo/paseo/pull/1625))
- Detach a subagent to run it on its own ([#1612](https://github.com/getpaseo/paseo/pull/1612))
- Add a project without creating a workspace
- Add a setting to show branch names instead of titles in the sidebar

### Improved

- Mid-turn thinking and mode changes now say they apply next turn
- PR merge options name their method: squash, merge, or rebase ([#1608](https://github.com/getpaseo/paseo/pull/1608) by [@mcowger](https://github.com/mcowger))
- A running agent's mode change is remembered for new agents
- Copy a provider's launch diagnostic in one tap ([#1611](https://github.com/getpaseo/paseo/pull/1611))

### Fixed

- OpenCode no longer scans your whole disk on macOS desktop ([#1626](https://github.com/getpaseo/paseo/pull/1626))
- Daemon no longer crashes when OpenAI speech has no API key ([#1368](https://github.com/getpaseo/paseo/pull/1368) by [@mcowger](https://github.com/mcowger))
- Reopening an archived Codex agent no longer hangs
- Claude's context meter no longer jumps to subagent usage
- Claude's context meter fills from the first message in a new session
- OpenCode's mode picker now respects your disabled modes ([#1366](https://github.com/getpaseo/paseo/pull/1366) by [@mcowger](https://github.com/mcowger))
- File links and @-mentions find files in dot-folders and deep paths ([#1609](https://github.com/getpaseo/paseo/pull/1609))
- Archiving a project's last workspace no longer makes it vanish ([#1631](https://github.com/getpaseo/paseo/pull/1631))
- Collapsed sidebar projects stay collapsed

## 0.1.97 - 2026-06-18

### Added

- **Simplify workspace model** — run multiple workspaces on the same code without a worktree, each with its own agents, terminals, and status ([#1539](https://github.com/getpaseo/paseo/pull/1539))
- **Reopen archived workspaces from History** — restore a past workspace even after its worktree was removed
- **Terminals show when their agent is working, idle, or waiting for input** ([#1507](https://github.com/getpaseo/paseo/pull/1507))
- **Attach files to agents on mobile** ([#1501](https://github.com/getpaseo/paseo/pull/1501))
- **Hide dotfiles in the file explorer** ([#1516](https://github.com/getpaseo/paseo/pull/1516) by [@yuruiz](https://github.com/yuruiz))
- **Pin terminal, browser, and new-tab buttons to the tab row and sidebar**
- **Create a new workspace with a keyboard shortcut**

### Improved

- Workspace titles come from your first prompt and are shorter ([#1563](https://github.com/getpaseo/paseo/pull/1563))
- Copy a workspace's branch or path from its hover card
- Terminals stay smooth under heavy output ([#1500](https://github.com/getpaseo/paseo/pull/1500))
- Worktrees are removed when their last workspace is archived ([#1562](https://github.com/getpaseo/paseo/pull/1562))
- Finish notifications include subagent results ([#1558](https://github.com/getpaseo/paseo/pull/1558))
- Cursor lists only models you can select ([#1556](https://github.com/getpaseo/paseo/pull/1556))
- ACP provider catalog updated to the latest registry versions

### Fixed

- Brief daemon slowdowns no longer drop your connection
- Linux AppImage updates no longer hang on quit or delete the app ([#1485](https://github.com/getpaseo/paseo/pull/1485) by [@xpufx](https://github.com/xpufx))
- Opening Providers settings no longer crashes on Android ([#1537](https://github.com/getpaseo/paseo/pull/1537))
- Coding-agent terminal shortcuts work on Windows ([#1509](https://github.com/getpaseo/paseo/pull/1509))
- ACP and Kimi sessions can be imported again ([#1510](https://github.com/getpaseo/paseo/pull/1510) by [@wbxl2000](https://github.com/wbxl2000))
- ACP agents shut down without leaving orphaned processes ([#1460](https://github.com/getpaseo/paseo/pull/1460) by [@yeshan333](https://github.com/yeshan333))
- Imported session previews show clean prompts ([#1502](https://github.com/getpaseo/paseo/pull/1502))
- Local pairing offers use the correct app URL ([#1187](https://github.com/getpaseo/paseo/pull/1187) by [@aibaiiqpl](https://github.com/aibaiiqpl))
- The app no longer freezes from repeated provider re-probes
- Removing a project from the sidebar now removes the project itself instead of leaving it behind
- Workspace shortcut numbers no longer appear for the wrong key ([#1580](https://github.com/getpaseo/paseo/pull/1580) by [@cleiter](https://github.com/cleiter))
- Chats no longer hang when a message contains unmatched backticks ([#1585](https://github.com/getpaseo/paseo/pull/1585) by [@thaning0](https://github.com/thaning0))

## 0.1.96 - 2026-06-13

_This release only fixes an Android issue — desktop users don't need to update._

### Fixed

- On Android, the sidebar no longer reappears and gets stuck after you open a chat

## 0.1.95 - 2026-06-13

### Added

- **Attach any file to agents on desktop** ([#1474](https://github.com/getpaseo/paseo/pull/1474))

### Improved

- The git push button shows before merge actions when your branch is ahead ([#1488](https://github.com/getpaseo/paseo/pull/1488))
- SVG attachments are uploaded to disk
- Switching workspaces feels smoother

### Fixed

- Fixed cases where outdated GitHub data could be shown ([#1491](https://github.com/getpaseo/paseo/pull/1491))
- Uploaded images in PR comments and review threads now load in the PR panel ([#1486](https://github.com/getpaseo/paseo/pull/1486))
- Opening a project whose folder is missing shows a clear error ([#1490](https://github.com/getpaseo/paseo/pull/1490))
- The new workspace title moves out of the way of the keyboard ([#1489](https://github.com/getpaseo/paseo/pull/1489))
- Sidebars no longer open on their own on Android

## 0.1.94 - 2026-06-12

### Added

- **Attach pull request comments, reviews, threads, and failed check logs to chat from the PR panel** ([#1400](https://github.com/getpaseo/paseo/pull/1400))
- **Use Paseo in Arabic, Chinese, English, French, Russian, and Spanish** ([#1282](https://github.com/getpaseo/paseo/pull/1282), [#1478](https://github.com/getpaseo/paseo/pull/1478) by [@chyendongnhanh338](https://github.com/chyendongnhanh338), [@dwyanewang](https://github.com/dwyanewang))
- **Create reusable terminal profiles from Host settings**
- **Open workspaces in Antigravity** ([#1424](https://github.com/getpaseo/paseo/pull/1424) by [@krumpyzoid](https://github.com/krumpyzoid))

### Improved

- Claude skills appear in prompt autocomplete as you type ([#1464](https://github.com/getpaseo/paseo/pull/1464))
- Copy file paths directly from file preview tab menus ([#1473](https://github.com/getpaseo/paseo/pull/1473))
- PR status stays current after an agent merges a branch ([#1455](https://github.com/getpaseo/paseo/pull/1455))
- Workspace tabs stay fast by retaining only the active workspace screens ([#1472](https://github.com/getpaseo/paseo/pull/1472))

### Fixed

- Composer send shortcuts no longer conflict with other keyboard shortcuts
- Multi-question prompts advance one answer at a time ([#1462](https://github.com/getpaseo/paseo/pull/1462))
- Imported Pi sessions keep their original model and thinking settings ([#1441](https://github.com/getpaseo/paseo/pull/1441) by [@thomasaull](https://github.com/thomasaull))
- Reconnecting to a desktop host keeps the saved shell and workspace route
- Worktree terminals no longer appear in parent workspaces
- Mobile reconnects show the welcome screen correctly

## 0.1.93 - 2026-06-10

### Added

- **Claude Fable 5 is available in the Claude model picker** ([#1443](https://github.com/getpaseo/paseo/pull/1443) by [@0-Captain](https://github.com/0-Captain))

## 0.1.92 - 2026-06-10

### Added

- **Skills autocomplete inside prompts**

### Improved

- Provider catalog is inline in Host settings ([#1423](https://github.com/getpaseo/paseo/pull/1423))
- Manual update checks skip staged rollout delays
- CodeWhale replaces DeepSeek TUI in the provider catalog
- ACP provider catalog entries are updated for Cline, Codebuddy Code, DimCode, Factory Droid, Gemini, Nova, and Qoder
- OMP has its own icon and website page
- Model selector descriptions are clearer
- ACP provider errors show the provider's real failure message

### Fixed

- New Paseo worktree branches can push their first commits
- Imported sessions no longer open blank or in the wrong workspace
- Windows Explorer opens the selected workspace instead of Documents ([#1412](https://github.com/getpaseo/paseo/pull/1412) by [@bjspi](https://github.com/bjspi))
- Windows editor shortcuts installed as command shims launch correctly ([#1387](https://github.com/getpaseo/paseo/pull/1387) by [@Peter7896](https://github.com/Peter7896))
- ACP providers that cannot use MCP servers can start correctly
- Removed hosts no longer leave host pages stuck connecting
- File preview links open in your external browser
- Chat stays pinned to the latest message while output streams
- The mobile composer send button no longer shifts while typing

## 0.1.91 - 2026-06-08

### Added

- **Open multiple desktop windows** ([#1355](https://github.com/getpaseo/paseo/pull/1355) by [@arieel-ost](https://github.com/arieel-ost))
- **Open browser pop-ups and links inside workspace tabs** ([#1375](https://github.com/getpaseo/paseo/pull/1375))
- **Use the command center from mobile**
- **Add OMP as a provider** ([#1388](https://github.com/getpaseo/paseo/pull/1388))

### Improved

- New workspaces remember your last provider, mode, and thinking choices
- Git controls now default ready branches to pull requests and hide unavailable pull or push actions
- Desktop-managed hosts recover more reliably after stale daemon state
- Daemon status now explains authentication failures
- Project search skips Python virtual environments ([#1356](https://github.com/getpaseo/paseo/pull/1356))
- Config files can include `$schema` for editor help
- Claude MCP servers preserve always-load tool settings ([#1333](https://github.com/getpaseo/paseo/pull/1333) by [@nodomain](https://github.com/nodomain))
- Claude profiles keep their configured models ([#1311](https://github.com/getpaseo/paseo/pull/1311) by [@ilteoood](https://github.com/ilteoood))
- Provider loading can wait longer on slow machines ([#1346](https://github.com/getpaseo/paseo/pull/1346) by [@nodomain](https://github.com/nodomain))
- The Kimi catalog entry now points to Kimi Code CLI ([#1403](https://github.com/getpaseo/paseo/pull/1403) by [@wbxl2000](https://github.com/wbxl2000))
- ACP provider catalog entries are updated for Auggie, Claude Agent, Cline, Codebuddy Code, DimCode, Factory Droid, fast-agent, Gemini, GitHub Copilot, and Nova
- Local dictation crash reports show more useful details ([#1379](https://github.com/getpaseo/paseo/pull/1379))
- Daemon logs show why managed workers exit

### Fixed

- Pi compaction slash commands run correctly ([#1338](https://github.com/getpaseo/paseo/pull/1338) by [@chyendongnhanh338](https://github.com/chyendongnhanh338))
- Auto-archiving still works after a merged PR branch is deleted ([#1378](https://github.com/getpaseo/paseo/pull/1378))
- Worktrees can check out existing branch refs correctly ([#1358](https://github.com/getpaseo/paseo/pull/1358) by [@dixonl90](https://github.com/dixonl90))
- File downloads work when daemon password protection is enabled ([#1351](https://github.com/getpaseo/paseo/pull/1351) by [@nodomain](https://github.com/nodomain))
- iOS markdown links are tappable again ([#1334](https://github.com/getpaseo/paseo/pull/1334) by [@kaspesi](https://github.com/kaspesi))
- iOS markdown images render correctly
- Windows workspaces load their providers correctly ([#1329](https://github.com/getpaseo/paseo/pull/1329))
- Removing a localhost host stops its local daemon ([#1297](https://github.com/getpaseo/paseo/pull/1297) by [@mcowger](https://github.com/mcowger))
- Provider settings sheets stack correctly
- The new workspace screen no longer opens behind the mobile sidebar
- Global agent listing works again ([#1420](https://github.com/getpaseo/paseo/pull/1420))
- OpenCode compaction summaries stay out of chat
- OpenCode agents sharing a workspace keep their own Paseo tools

## 0.1.90 - 2026-06-04

### Added

- **Group the sidebar by status so workspaces waiting on you, ready to review, working, and done are visible at a glance** ([#1317](https://github.com/getpaseo/paseo/pull/1317))
- **Start a new workspace from the global sidebar button without choosing a project first** ([#1324](https://github.com/getpaseo/paseo/pull/1324))
- **Open the active file directly in your editor, file manager, or GitHub instead of only opening the workspace root** ([#1285](https://github.com/getpaseo/paseo/pull/1285) by [@aaronzhongg](https://github.com/aaronzhongg))
- **Automatically archive clean PR workspaces after the PR is merged from host settings** ([#1313](https://github.com/getpaseo/paseo/pull/1313))
- **Desktop-managed Paseo skills stay current after installing a newer desktop build** ([#1309](https://github.com/getpaseo/paseo/pull/1309))
- **Dart files and Dart code blocks are now syntax-highlighted** ([#1326](https://github.com/getpaseo/paseo/pull/1326))

### Improved

- Sidebar workspaces can be marked as read when they are ready to review or failed ([#1317](https://github.com/getpaseo/paseo/pull/1317))
- Child agents keep unattended permissions when delegated across providers ([#1315](https://github.com/getpaseo/paseo/pull/1315))
- Scheduled agents open with the real prompt and title instead of looking empty ([#1316](https://github.com/getpaseo/paseo/pull/1316))
- Git controls prioritize the action that gets a ready branch shipped ([#1316](https://github.com/getpaseo/paseo/pull/1316))
- Multiple agent questions are shown one at a time
- OpenCode questions with free-write answers show the typed response in Paseo
- Delegated agent activity is visible on the parent workspace
- Sessions are ordered by latest activity
- ACP provider catalog entries are updated for Claude Agent, Cline, Codebuddy Code, Factory Droid, and Qoder

### Fixed

- Timeline catch-up no longer leaves older messages unloaded
- Markdown code in file previews renders correctly
- Long dictation retries no longer stall new audio
- Settings host picker navigation works from host settings pages
- Diff gutter rows stay aligned with changed code
- Mobile sidebar gestures stay responsive under load
- Compact sheets keep their footer and bottom spacing visible

## 0.1.89 - 2026-06-02

### Added

- **Open workspace services through public service proxy links** ([#1280](https://github.com/getpaseo/paseo/pull/1280) by [@mcowger](https://github.com/mcowger))
- **Choose where new worktrees are created** ([#1230](https://github.com/getpaseo/paseo/pull/1230) by [@mcowger](https://github.com/mcowger))
- **Desktop windows reopen at the same size and position** ([#1224](https://github.com/getpaseo/paseo/pull/1224) by [@everton-dgn](https://github.com/everton-dgn))
- **Delegated agents can run independently and send recurring heartbeat updates**

### Improved

- Composer controls fit better in narrow panes
- Fork pull request badges stay visible in worktrees
- Cline in the ACP catalog is updated to v3

### Fixed

- Archiving a worktree finishes even if teardown hits an error ([#1260](https://github.com/getpaseo/paseo/pull/1260) by [@mcowger](https://github.com/mcowger))
- iOS chat messages render bold, italics, strikethrough, and line breaks correctly ([#1254](https://github.com/getpaseo/paseo/pull/1254) by [@outofrange-consulting](https://github.com/outofrange-consulting))
- Right-edge split pane resizing no longer clips ([#1261](https://github.com/getpaseo/paseo/pull/1261) by [@everton-dgn](https://github.com/everton-dgn))
- Pi extension command output no longer hangs
- Delegated agents no longer appear in workspace alert counts

## 0.1.88 - 2026-06-01

### Added

- **Choose an app theme from the new Appearance settings**
- **Set a custom interface font**
- **Set a custom code font**
- **Adjust the interface text size**
- **Adjust the code text size**
- **Choose a syntax highlighting theme**
- **Keep cron schedules aligned to a chosen time zone** ([#1232](https://github.com/getpaseo/paseo/pull/1232) by [@damselem](https://github.com/damselem))

### Improved

- Settings now has a flatter sidebar with a host picker
- Workspace tab switching is faster
- Compact composers now show context usage as a percentage
- Agent terminals opened in workspace subdirectories now appear with the rest of the workspace terminals
- macOS displays can idle normally while the desktop app is open ([#1242](https://github.com/getpaseo/paseo/pull/1242) by [@fireblue](https://github.com/fireblue))
- Large generated diffs now show a clear too-large placeholder instead of trying to render the whole file

### Fixed

- Chat history catches up correctly around long-running tool updates
- Terminal panes keep the right size after splitting or resizing panes
- Restored terminal snapshots reflow correctly after the pane size changes
- Workspace scripts menus keep the right size after launching a service
- iOS chat messages no longer hide inline links, URLs, or linked file paths ([#1257](https://github.com/getpaseo/paseo/pull/1257) by [@outofrange-consulting](https://github.com/outofrange-consulting))

## 0.1.87 - 2026-05-30

### Added

- Permission prompts from OpenCode subagents now surface in Paseo so you can approve or deny them

### Fixed

- Fixed an intermittent Android crash while animated views were drawing
- Fixed mobile bottom sheets not reopening after being dismissed

## 0.1.86 - 2026-05-29

### Added

- **Launch Grok (xAI) as a coding agent**
- **Fast mode for Claude Opus**
- **Multilingual local dictation with the new Parakeet v3 speech model**

### Improved

- Edit, Write, and Read tool calls are now syntax-highlighted
- The model selector shows the error when a provider fails to load
- The About page shows the versions of connected host daemons
- Refresh git diffs on demand with a new refresh button
- Previews can open readable files outside the current workspace
- Projects without an icon now show a colored icon instead of a grey placeholder
- Auto-generated agent titles and worktree branch names now use your configured provider fallbacks ([#1219](https://github.com/getpaseo/paseo/pull/1219) by [@mcowger](https://github.com/mcowger))
- Local dictation keeps its speech models out of the daemon, lowering its memory use

### Fixed

- On mobile, the whole composer now stays above the keyboard so the subagents track and draft pills no longer hide behind it
- The mobile agent timeline now catches up fully after reconnecting, so no messages go missing
- The slash command menu no longer shows /clear twice

## 0.1.85 - 2026-05-29

### Added

- **Opus 4.8 in the Claude model picker**, with a 1M-context variant

### Improved

- Archiving a worktree now keeps its agents under the archived list instead of removing them
- Archiving an agent cleans up any schedules targeting it

## 0.1.84 - 2026-05-28

### Added

- **Auto-accept tool calls for OpenCode agents**

### Improved

- Copy an OpenCode resume command to continue the session outside Paseo
- Model selector lists every enabled provider, with a Retry button when one fails to load
- Provider settings are easier to search and manage
- Other agents connecting to Paseo via MCP see the same providers, models, and modes as the app ([#1198](https://github.com/getpaseo/paseo/pull/1198))
- OpenCode Edit tool calls render as inline diffs
- Typing a slash command shows the best match first
- Daemon starts faster on workspaces with many git folders
- Markdown lists have tighter spacing
- Less jank when streaming agent responses
- User message footer controls align with the rest of the chat
- Agent mode controls use a cleaner monochrome treatment
- Compact layouts move the context ring to the footer right edge

### Fixed

- Allow selecting text in the chat on mobile ([#1153](https://github.com/getpaseo/paseo/pull/1153) by [@muzhi1991](https://github.com/muzhi1991))
- Submitting a Pi question no longer looks like a second prompt opened ([#1188](https://github.com/getpaseo/paseo/pull/1188) by [@yuruiz](https://github.com/yuruiz))
- Daemon memory leak from unbounded workspace git caches ([#1200](https://github.com/getpaseo/paseo/pull/1200))
- Provider diagnostics include the command override binary path ([#1191](https://github.com/getpaseo/paseo/pull/1191))
- OpenCode MCP servers connect correctly when the daemon binds to wildcard addresses
- Tool calls from MCP servers that return non-spec output no longer fail validation

## 0.1.83 - 2026-05-26

### Fixed

- Creating an agent via MCP now waits for it to actually start, so failures surface as a clear create error
- Scheduling an agent via MCP no longer rejects blank cadence placeholders
- Draft messages show the agent mode chip again on models without thinking options

## 0.1.82 - 2026-05-26

### Added

- **Rewind chat or files from any user message** ([#1154](https://github.com/getpaseo/paseo/pull/1154))
- **See the cumulative cost of an agent session** ([#1163](https://github.com/getpaseo/paseo/pull/1163))
- **Drop files onto the terminal to insert their paths** ([#1173](https://github.com/getpaseo/paseo/pull/1173))
- **Tap a file path in the terminal to open it in the workspace preview** ([#1174](https://github.com/getpaseo/paseo/pull/1174))
- **Approve OpenCode permissions for the whole session** ([#1168](https://github.com/getpaseo/paseo/pull/1168))
- **Workspace scripts now appear on the mobile header** ([#1093](https://github.com/getpaseo/paseo/pull/1093) by [@ayhanmalkoc](https://github.com/ayhanmalkoc))
- Devin CLI in the ACP provider catalog (by [@Alcimerio](https://github.com/Alcimerio))
- OpenCode agents show their mode colors

### Improved

- Mobile terminal keyboard hides when you open a sidebar
- Tool activity for read, write, and OpenCode tools renders more consistently ([#1171](https://github.com/getpaseo/paseo/pull/1171))
- Compact workspace header actions are tidier
- Settings latency readouts are easier to scan ([#1170](https://github.com/getpaseo/paseo/pull/1170))
- Pull request merge is available as soon as GitHub reports the PR is ready ([#1172](https://github.com/getpaseo/paseo/pull/1172))

### Fixed

- Mobile slash command autocomplete no longer flickers or mis-layers
- Interrupting an OpenCode agent returns it to idle instead of showing an error ([#1169](https://github.com/getpaseo/paseo/pull/1169))
- Provider model selection per workspace is honored ([#1167](https://github.com/getpaseo/paseo/pull/1167))
- Draft composer keeps the permission mode you selected ([#1175](https://github.com/getpaseo/paseo/pull/1175))
- Terminal color queries no longer return malformed replies
- File links in chat no longer crash when a message contains a bare '%' (by [@Elliotwu-7](https://github.com/Elliotwu-7))

## 0.1.81 - 2026-05-24

### Added

- **Paseo can now be installed as a web app from supported browsers** ([#1144](https://github.com/getpaseo/paseo/pull/1144))
- **Pi extension dialogs now appear as Paseo permission prompts** ([#1134](https://github.com/getpaseo/paseo/pull/1134) by [@yuruiz](https://github.com/yuruiz))
- Added community links and a home button to the sidebar

### Improved

- **Mobile terminals load faster and restore existing output more smoothly** ([#1147](https://github.com/getpaseo/paseo/pull/1147))
- Copying assistant messages preserves formatting
- Agent metadata fallback failures now log each provider attempt for easier debugging

### Fixed

- Android: slash command suggestions stay interactive when opened from the composer
- macOS: Alt+letter shortcuts work again
- Terminal panes no longer flicker during resize
- OpenCode MCP servers are injected once instead of being connected twice
- Import session no longer shows empty sessions
- Worktree archive status no longer reports false unpushed commits ([#1158](https://github.com/getpaseo/paseo/pull/1158))
- The `/exit`, `/quit`, and `/q` slash command aliases now show as one row
- Shortcut chord badges are readable in light mode
- Segmented controls show their track under every segment
- Sheet header search text is readable in dark mode

## 0.1.80 - 2026-05-21

### Fixed

- Opening dropdown menus no longer crashes on mobile

## 0.1.79 - 2026-05-21

### Added

- **Pi has been revamped with first-class support**
  - Runs through your installed Pi CLI, so your Pi extensions and configuration carry over
  - Pi agents can call Paseo tools when you have the Pi MCP extension installed
  - Import a Pi session you started in the terminal
  - Copy Pi's resume command from any agent to continue the session in your terminal
  - Windows: Pi sessions match correctly across symlinked and junctioned workspace paths
- **New home screen with quick tiles for adding a project, importing a session, setting up providers, and pairing a device**
- **Create an agent directly into a fresh worktree that auto-archives when the run finishes**
- **Set a custom system prompt that applies to every agent you start**
- **Rename workspaces, terminals, and agent tabs** ([#531](https://github.com/getpaseo/paseo/pull/531))
- **DeepSeek TUI in the ACP provider catalog** ([#1096](https://github.com/getpaseo/paseo/pull/1096))
- **Kiro CLI in the ACP provider catalog** (by [@huhusmang](https://github.com/huhusmang))
- Catalog providers show their icons in the model picker ([#1098](https://github.com/getpaseo/paseo/pull/1098))
- Custom environment variables passed when creating an agent now reach the agent process ([#1112](https://github.com/getpaseo/paseo/pull/1112))
- NixOS module supports the public TLS option for self-hosted relays ([#1106](https://github.com/getpaseo/paseo/pull/1106) by [@yzx9](https://github.com/yzx9))

### Improved

- **Stale host connections recover automatically without a manual refresh**
- Paseo opens to the workspace you were on last time you used it ([#1101](https://github.com/getpaseo/paseo/pull/1101))
- Workspaces remember which editor you opened them in
- Outdated daemons now suggest an upgrade when they receive a command they don't understand
- Voice mode is hidden while an agent is running
- Agent file-link tooltips show the full resolved file path ([#1088](https://github.com/getpaseo/paseo/pull/1088))
- Workspace git status refreshes less aggressively in the background ([#1102](https://github.com/getpaseo/paseo/pull/1102))

### Fixed

- macOS desktop no longer freezes after the display wakes from sleep ([#745](https://github.com/getpaseo/paseo/pull/745))
- Windows: Codex picks up the Microsoft Store install correctly ([#1020](https://github.com/getpaseo/paseo/pull/1020) by [@32r4](https://github.com/32r4))
- Workspace selection survives a daemon restart ([#1111](https://github.com/getpaseo/paseo/pull/1111))
- Cursor agents wait for slash commands to load before listing them ([#1099](https://github.com/getpaseo/paseo/pull/1099) by [@chrisbanes](https://github.com/chrisbanes))
- Codex sub-agents keep running through transient child process errors (by [@xy-plus](https://github.com/xy-plus))
- iPad terminals send Ctrl+C correctly from a hardware keyboard (by [@samatar26](https://github.com/samatar26))
- Git filenames with non-ASCII characters render correctly (by [@samatar26](https://github.com/samatar26))
- Paste shortcuts work on Dvorak keyboard layouts (by [@qin-nz](https://github.com/qin-nz))
- Claude file links resolve correctly for projects whose paths need SDK encoding
- Duplicate Claude result text no longer appears in chat ([#1095](https://github.com/getpaseo/paseo/pull/1095))
- Dynamic UI styles no longer leak CSS rules across the page ([#1103](https://github.com/getpaseo/paseo/pull/1103))
- Relay handshakes reject sessions that try to change encryption keys mid-flight ([#1037](https://github.com/getpaseo/paseo/pull/1037) by [@joaosa](https://github.com/joaosa))

## 0.1.78 - 2026-05-18

### Improved

- **Mobile model selector is faster and more straightforward** Picking a model, mode, or thinking option takes fewer taps

### Fixed

- Splitting a pane no longer loses your scroll position
- Typing in mobile sheets no longer flickers
- Sheets on mobile web no longer crash when swiped to dismiss

## 0.1.77 - 2026-05-18

### Added

- **Slash commands to end and restart an agent**
- **Syntax highlighting for code blocks in chat**
- **Copy button on code blocks in chat**
- **Configurable terminal scrollback** ([#1021](https://github.com/getpaseo/paseo/pull/1021) by [@32r4](https://github.com/32r4))
- Assistant file links open at a specific line range when one is included
- Mode icons appear in the agent status menu ([#1059](https://github.com/getpaseo/paseo/pull/1059) by [@32r4](https://github.com/32r4))
- MCP exposes schedule update, logs, and run-once tools ([#1032](https://github.com/getpaseo/paseo/pull/1032) by [@skevetter](https://github.com/skevetter))
- Self-hosted relays can use a different TLS setting for the public endpoint ([#1045](https://github.com/getpaseo/paseo/pull/1045) by [@yzx9](https://github.com/yzx9))

### Improved

- User messages now have a distinct bubble fill for clearer chat hierarchy
- Closing a tab returns to its parent tab
- Diff rows show the full file path on hover ([#1061](https://github.com/getpaseo/paseo/pull/1061) by [@Myriad-Dreamin](https://github.com/Myriad-Dreamin))
- The CLI shows the remote daemon host when `ls` cannot connect ([#1043](https://github.com/getpaseo/paseo/pull/1043) by [@mturac](https://github.com/mturac))
- Nix install of the daemon is smaller ([#966](https://github.com/getpaseo/paseo/pull/966) by [@ixxie](https://github.com/ixxie))
- Nix install honors home-manager profile paths when inheriting the user PATH ([#1040](https://github.com/getpaseo/paseo/pull/1040) by [@ixxie](https://github.com/ixxie))

### Fixed

- OpenCode probes no longer create empty sessions
- OpenCode custom commands no longer hang
- OpenCode session imports succeed across more environments
- Native diff rows expand correctly ([#940](https://github.com/getpaseo/paseo/pull/940) by [@bolasblack](https://github.com/bolasblack))
- Mobile sidebar interactions work correctly on web ([#900](https://github.com/getpaseo/paseo/pull/900) by [@nikuscs](https://github.com/nikuscs))
- Mobile web drag gestures fire reliably ([#1048](https://github.com/getpaseo/paseo/pull/1048) by [@nikuscs](https://github.com/nikuscs))
- Mobile web drag-and-drop activates correctly ([#1048](https://github.com/getpaseo/paseo/pull/1048) by [@nikuscs](https://github.com/nikuscs))
- iOS Safari no longer zooms when focusing the composer ([#1048](https://github.com/getpaseo/paseo/pull/1048) by [@nikuscs](https://github.com/nikuscs))
- Enter behavior in the mobile web composer is consistent ([#1048](https://github.com/getpaseo/paseo/pull/1048) by [@nikuscs](https://github.com/nikuscs))
- Composer no longer flickers when resizing with long prompts
- Inline code links in assistant messages open the correct file
- Host switcher popover is wide enough to show host names ([#981](https://github.com/getpaseo/paseo/pull/981) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))
- Windows: importing existing sessions matches paths correctly ([#1012](https://github.com/getpaseo/paseo/pull/1012) by [@kj1534](https://github.com/kj1534))

## 0.1.76 - 2026-05-15

### Added

- **Chat timestamps and turn durations** Every message shows when it was sent, and each turn surfaces how long the agent took
- **Auto Review permission mode for Claude Code and Codex** Agents stop after each assistant turn for review instead of running unattended ([#928](https://github.com/getpaseo/paseo/pull/928), [#963](https://github.com/getpaseo/paseo/pull/963) by [@bolasblack](https://github.com/bolasblack))
- Surface Codex's context compaction events and the `/compact` command in chat
- Optional auto-archive for worktrees once their PR merges
- Paste a GitHub PR or issue URL into the composer to attach it as context
- Surface GitHub auto-merge actions in the PR hover card
- Show all PR check counts in the PR hover card
- Rename a project to disambiguate duplicates that share a folder name
- Confirm before archiving a worktree with uncommitted or unpushed work
- Claude Code now picks up models from `~/.claude/settings.json` so custom model lists show up in the model picker
- Local Claude Code settings (`.claude/settings.local.json`) apply per workspace
- Diagnostics for generic ACP providers surface in the model picker
- Allow setting fast mode for Paseo subagents ([#909](https://github.com/getpaseo/paseo/pull/909), [#910](https://github.com/getpaseo/paseo/pull/910) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))

### Improved

- Surface Claude error messages in chat instead of ending the turn silently
- Workspace checkout picker auto-selects when a single PR is attached
- New workspace flow honors the currently checked-out branch when branching off ([#909](https://github.com/getpaseo/paseo/pull/908) by [@sbtobb](https://github.com/sbtobb))
- OpenCode models from console subscription providers now appear in the model picker ([#917](https://github.com/getpaseo/paseo/pull/917) by [@t2o2](https://github.com/t2o2))
- Cursor model picker reflects the models advertised by the Cursor ACP client ([#958](https://github.com/getpaseo/paseo/pull/958) by [@chrisbanes](https://github.com/chrisbanes))

### Fixed

- iPad hardware Enter submits the composer ([#919](https://github.com/getpaseo/paseo/pull/919) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))
- PR status falls back to a non-checks query for fine-grained GitHub tokens ([#932](https://github.com/getpaseo/paseo/pull/932) by [@32r4](https://github.com/32r4))
- ACP errors display as readable text instead of `[object Object]`
- OpenCode no longer hangs on retry when the upstream provider stalls
- Worktree ahead count is correct when the upstream branch has been deleted
- Branch-off worktrees track the correct upstream
- File changes view works on empty repositories with no commits yet
- Assistant message file links open the correct file
- Default thinking option matches the selected model's capabilities
- Shift+Enter works again in terminal input modes
- Duplicate project entries no longer appear after reopening a project
- Pi-backed sessions recover after a Copilot 413 instead of staying stuck
- Skip probing unrelated executable candidates when launching agents
- Relay E2EE reconnects cleanly under racing connect/disconnect
- Workspace kind stays in sync with project kind after reconfiguration
- zsh integration files install with usable runtime modes
- MCP worktree cache refreshes after create and archive ([#911](https://github.com/getpaseo/paseo/pull/911) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))

## 0.1.75 - 2026-05-12

### Added

- Set the speech-to-text language used by dictation and voice mode from settings ([#941](https://github.com/getpaseo/paseo/pull/941))

### Fixed

- Codex resume failures now surface as explicit errors instead of leaving the agent silently stuck ([#947](https://github.com/getpaseo/paseo/pull/947))
- Custom providers extending Codex now route correctly when they set a custom `OPENAI_BASE_URL` ([#915](https://github.com/getpaseo/paseo/pull/915))
- Fixed Copilot's **Allow All** mode (renamed from Autopilot) ([#935](https://github.com/getpaseo/paseo/pull/935))
- Desktop: daemon startup no longer fails when a stale PID file is left next to a still-running daemon ([#913](https://github.com/getpaseo/paseo/pull/913) by [@biaoma-ty](https://github.com/biaoma-ty))
- iPhone HEIC photos now attach correctly from the image picker ([#934](https://github.com/getpaseo/paseo/pull/934))
- Scheduled agents now archive automatically after each run ([#945](https://github.com/getpaseo/paseo/pull/945))
- Windows: Codex command summaries trim `pwsh`, `powershell`, or `cmd` wrappers ([#931](https://github.com/getpaseo/paseo/pull/931) by [@32r4](https://github.com/32r4))
- iPad: settings sidebar and main sidebar respect the top safe area in wide layouts ([#922](https://github.com/getpaseo/paseo/pull/922), [#937](https://github.com/getpaseo/paseo/pull/937) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))

## 0.1.74 - 2026-05-11

### Fixed

- **OpenCode agent turns no longer stall** Paseo now follows OpenCode's global event stream, so turns stream reliably without falling back to fragile recovery paths ([#916](https://github.com/getpaseo/paseo/pull/916))

## 0.1.73 - 2026-05-10

### Fixed

- **OpenCode agents work again on OpenCode 1.14.42+** ([#895](https://github.com/getpaseo/paseo/pull/895), [#902](https://github.com/getpaseo/paseo/pull/902), [#904](https://github.com/getpaseo/paseo/pull/904) by [@atomlink-ye](https://github.com/atomlink-ye), [@plutofog](https://github.com/plutofog))
- Web: opening a workspace no longer hangs in browsers without `crypto.randomUUID` ([#858](https://github.com/getpaseo/paseo/pull/858) by [@cokekitten](https://github.com/cokekitten))
- Codex sub-agent child tool calls now report a final failure state instead of staying as "running" ([#899](https://github.com/getpaseo/paseo/pull/899))
- Old relay pairing URLs without an explicit TLS flag work again ([#896](https://github.com/getpaseo/paseo/pull/896))
- macOS: the tab-jump shortcut no longer collides with system shortcuts ([#859](https://github.com/getpaseo/paseo/pull/859) by [@nikuscs](https://github.com/nikuscs))
- Web: the composer no longer triggers a bottom-sheet keyboard on desktop browsers ([#898](https://github.com/getpaseo/paseo/pull/898) by [@nikuscs](https://github.com/nikuscs))
- Windows: git operations no longer flash a console window on each invocation ([#897](https://github.com/getpaseo/paseo/pull/897))
- File explorer no longer follows symlinks outside the workspace root ([#847](https://github.com/getpaseo/paseo/pull/847) by [@joaosa](https://github.com/joaosa))
- Desktop only opens external URLs via http(s) and mailto schemes ([#845](https://github.com/getpaseo/paseo/pull/845) by [@joaosa](https://github.com/joaosa))
- MCP debug request logs now redact request bodies ([#842](https://github.com/getpaseo/paseo/pull/842) by [@joaosa](https://github.com/joaosa))

## 0.1.72 - 2026-05-10

### Fixed

- **Codex approval prompts no longer hang** Fixes a regression introduced in 0.1.70 where Codex agents would wait forever on command and file approvals — the prompt never reached the app and the agent stayed stuck in "running" ([#866](https://github.com/getpaseo/paseo/pull/866), [#869](https://github.com/getpaseo/paseo/pull/869))
- **Windows: daemon no longer crashes when Codex emits non-JSON output** Localized stdout lines from the Codex CLI are now ignored instead of taking down the daemon worker ([#866](https://github.com/getpaseo/paseo/pull/866))
- Drag-and-drop images onto the new workspace screen now works ([#850](https://github.com/getpaseo/paseo/pull/850))
- Archiving a worktree from the toolbar redirects you immediately instead of leaving you on the dead screen for a beat ([#852](https://github.com/getpaseo/paseo/pull/852))
- Pi-backed sessions now shut down cleanly when you close them, releasing extension resources on the Pi side ([#863](https://github.com/getpaseo/paseo/pull/863))

## 0.1.71 - 2026-05-09

### Added

- **Import existing Claude, Codex, and OpenCode sessions** into Paseo — pick up a conversation you started in the terminal and keep going from the app, with the full timeline ([#766](https://github.com/getpaseo/paseo/pull/766), [#833](https://github.com/getpaseo/paseo/pull/833))
- **Subagents now appear in a collapsible section above the composer** so you can jump into agents your main agent spawned ([#532](https://github.com/getpaseo/paseo/pull/532))
- Merge a pull request directly from the checkout pane ([#814](https://github.com/getpaseo/paseo/pull/814))
- Customize the per-project prompts Paseo uses to auto-generate agent titles, branch names, commit messages, and pull request descriptions ([#836](https://github.com/getpaseo/paseo/pull/836))
- Open an empty workspace without typing a prompt first ([#834](https://github.com/getpaseo/paseo/pull/834))
- Project settings are now grouped with inline links to the relevant docs ([#837](https://github.com/getpaseo/paseo/pull/837))
- Rich context menu on desktop — copy link, copy image, and spellcheck suggestions
- Archiving a Codex-backed agent now archives the underlying native Codex thread too ([#827](https://github.com/getpaseo/paseo/pull/827) by [@32r4](https://github.com/32r4))

### Improved

- Opening a workspace auto-focuses the agent that needs your attention ([#828](https://github.com/getpaseo/paseo/pull/828))
- An unattended agent that spawns a sub-agent on a different provider via MCP now starts the sub-agent in unattended mode too

### Fixed

- iOS project picker now submits the typed path ([#831](https://github.com/getpaseo/paseo/pull/831))
- System messages and chat mentions routed to multiple agents now reach every recipient consistently ([#830](https://github.com/getpaseo/paseo/pull/830))
- Clicking a Markdown link in agent output no longer reloads the desktop app on top of opening the link
- macOS desktop tab-jump shortcuts now use Cmd+Option+1-9, avoiding conflicts with Option-based international keyboard characters such as `@`

### Security

- Local state files (daemon keypair, stored credentials, persisted config) are now readable only by the owning user ([#825](https://github.com/getpaseo/paseo/pull/825) by [@joaosa](https://github.com/joaosa))

## 0.1.70 - 2026-05-08

### Breaking

- **Claude agents now require `claude` on your PATH** Install Claude Code globally (`npm install -g @anthropic-ai/claude-code`) before running a Claude agent — Paseo no longer ships a bundled fallback binary. Same posture as Codex and OpenCode, and shrinks the desktop install by ~210 MB per platform

### Added

- **One-click ACP providers** — add Cursor, Hermes, Qwen Coder, Kimi Code, and other ACP agents from a built-in catalog instead of writing config by hand
- Codex `/goal` slash command — set or update the goal mid-turn while a Codex agent is running
- Claude's Sonnet 4.6 1M context model is now selectable in the model picker
- Detect GitHub issue and PR URLs pasted into the composer search
- `paseo worktree create` CLI command, with parity to the MCP `create_worktree` tool
- `paseo schedule update` to edit a schedule in place without recreating it
- `paseo schedule run-once` for cron-style triggers, plus `--mode` on `schedule` and `loop`. Background runs now default to unattended mode
- Projects settings now lists workspaces from any remote — GitLab, Gitea, Bitbucket, self-hosted, and SSH-style URLs, not just GitHub ([#681](https://github.com/getpaseo/paseo/pull/681) by [@krumpyzoid](https://github.com/krumpyzoid))

### Improved

- Skills now install, update, and uninstall on demand instead of silently auto-syncing on every desktop launch
- Self-hosted relays can opt into `wss://` for TLS connections
- Workspace open targets only show options reachable from the current daemon
- Combobox search matches model descriptions, not just names
- Codex image attachments render inline as path markdown
- Subagent task notifications no longer clutter the parent agent's timeline
- Voice mode: quieter thinking tone and small UI polish
- Settings sidebar order: Projects now appears after General
- Electron upgraded to 41.2.0 for the desktop app

### Fixed

- **Claude agent: daemon no longer crashes mid-turn** when the underlying SDK fires a stray control message after the connection has been torn down
- **Windows:** Terminals start reliably and shut down cleanly without leaving stuck processes behind
- **Linux:** Workspace file watchers no longer storm with events on busy working trees, fixing CPU spikes on large repos ([#794](https://github.com/getpaseo/paseo/pull/794) by [@312223105](https://github.com/312223105))
- ACP-based agents launch terminal shell commands reliably ([#793](https://github.com/getpaseo/paseo/pull/793) by [@ebg1223](https://github.com/ebg1223))
- Checkout shortstat now counts untracked files ([#608](https://github.com/getpaseo/paseo/issues/608), [#762](https://github.com/getpaseo/paseo/pull/762) by [@somus](https://github.com/somus))
- Relay endpoints on port 443 use TLS automatically ([#774](https://github.com/getpaseo/paseo/pull/774) by [@caoer](https://github.com/caoer))
- Desktop CLI passthrough TTY handling — interactive commands now behave correctly when launched from the desktop app
- The CLI honors the `PASEO_PASSWORD` environment variable for password-protected daemons
- Daemon shutdown terminates all child processes cleanly using tree-kill
- Agent spawn paths handle missing executables and unusual install layouts more reliably
- OpenCode now forwards provider retry errors instead of silently swallowing them
- Codex import no longer reverts to the wrong default mode
- Pane keyboard shortcuts no longer fire while you're typing in an editable field
- Cold workspace URL navigation now lands in the correct sidebar entry on web
- Workspace navigation regression on web fixed
- Duplicate workspace shell navigation eliminated
- The 'Update installed' callout no longer flashes incorrectly
- Browser pane reload focus and devtools handling
- MCP terminal capture now includes scrollback
- Worktree branches no longer get renamed when an agent is created against an existing worktree from MCP
- Creating an agent in a subdirectory of a registered workspace now runs in that subdirectory instead of jumping up to the parent ([#551](https://github.com/getpaseo/paseo/issues/551))
- Non-GitHub project display names are derived from the remote owner/repo instead of the local path
- Desktop IPC wrapped in shared mutation/query hooks, fixing stale state and intermittent failures ([#761](https://github.com/getpaseo/paseo/issues/761))
- `paseo schedule create --host` now requires `--cwd` to avoid running schedules in the wrong directory
- `paseo schedule create --every` runs once immediately by default, then on the configured interval
- MCP `create_agent` validates the requested mode and refuses silent cross-provider inheritance

## 0.1.69 - 2026-05-05

### Fixed

- Paseo now recovers automatically when an internal daemon process crashes — your agents stay connected instead of getting stuck and you don't have to restart anything
- Answering an interactive question from a Claude agent now reaches Claude correctly instead of being dropped ([#760](https://github.com/getpaseo/paseo/pull/760) by [@somus](https://github.com/somus))

## 0.1.68 - 2026-05-05

### Fixed

- The desktop app no longer fails on first launch after a fresh install

## 0.1.67 - 2026-05-03

### Fixed

- Archiving a worktree or workspace feels instant instead of waiting on the daemon, with automatic rollback if it fails
- The built-in daemon toggle in desktop settings now actually takes effect
- Desktop settings no longer reset on app launch after a legacy migration
- Desktop daemon startup failures now surface on the splash screen and respond to retry, instead of leaving the app silently stuck
- Internal LLM calls (branch names, commit messages, PR text) no longer leave behind ephemeral agent sessions in your provider history

## 0.1.66 - 2026-05-03

### Fixed

- Streaming markdown preserves trailing newlines so paragraph spacing stays correct while the agent is still typing
- Agent initialization failures surface within 30 seconds instead of 5 minutes
- Terminals reply to ANSI cursor-position queries, so tools that ask for cursor location no longer hang

## 0.1.65 - 2026-05-03

### Added

- **In-app browser** — open a real web browser in any workspace to test your app ([#670](https://github.com/getpaseo/paseo/pull/670) by [@jasonkneen](https://github.com/jasonkneen))
- Inline review comments in the git diff pane. Tap a line number to start a comment ([#530](https://github.com/getpaseo/paseo/pull/530))
- Sub-agent activity is now shown for Codex, OpenCode, and Claude ([#672](https://github.com/getpaseo/paseo/pull/672), [#658](https://github.com/getpaseo/paseo/pull/658) by [@thisisryanswift](https://github.com/thisisryanswift))
- Pull and push your branch in one step from the git actions menu in the changes pane
- Resume existing agent sessions with `paseo import --provider <name> <id>` ([#632](https://github.com/getpaseo/paseo/pull/632))
- Password authentication and SSL support for daemon connections ([#635](https://github.com/getpaseo/paseo/pull/635))
- Connect to a daemon via relay using a pairing offer URL from the CLI ([#639](https://github.com/getpaseo/paseo/pull/639))
- **Windows:** Native ARM64 builds are now available
- Bundled Paseo skills now refresh automatically on desktop app launch

### Improved

- Codex streaming feels more responsive — message boundaries are preserved and output arrives sooner
- Terminal sessions run in a dedicated worker process for better stability
- New worktree branch names are derived from your prompt and attachments instead of a generic placeholder
- Review comment UI is cleaner and easier to scan
- The daemon's `/api/status` endpoint is now protected by password auth when one is configured

### Fixed

- **Apple Silicon Mac:** The desktop update pipeline now publishes manifests atomically, closing a race that could install the Intel build on Apple Silicon Macs and cause 100%+ renderer CPU usage. Affected users will self-heal — electron-updater's Rosetta detection migrates back to arm64 on the next update poll ([#555](https://github.com/getpaseo/paseo/issues/555))
- **Linux:** `.deb` and `.rpm` packages now show as `Paseo` in the dock and process list instead of `Paseo.bin`. `--no-sandbox` is now scoped to AppImage only, matching VS Code's sandbox handling ([#602](https://github.com/getpaseo/paseo/issues/602))
- **Windows:** Git diff commands no longer break on paths with special characters ([#629](https://github.com/getpaseo/paseo/pull/629))
- Cursor CLI and other ACP custom providers launch reliably ([#628](https://github.com/getpaseo/paseo/pull/628))
- Daemon stays up when WebSocket clients disconnect mid-stream, and crashes now write a fatal log entry instead of disappearing silently ([#613](https://github.com/getpaseo/paseo/pull/613) by [@yuruiz](https://github.com/yuruiz))
- Long agent timelines reconnect cleanly over the relay instead of looping through disconnects while catching up ([#657](https://github.com/getpaseo/paseo/pull/657) by [@fireblue](https://github.com/fireblue))
- Agent timelines refresh with smaller catch-up requests when you reopen an agent
- Terminal snapshots flush reliably before clients reconnect
- Workspace reconnects avoid unnecessary refresh work when the focused workspace is already current
- Voice dictation keeps recording when the agent tab loses focus
- OpenCode mode picker now lists agents available in every mode ([#606](https://github.com/getpaseo/paseo/pull/606) by [@thisisryanswift](https://github.com/thisisryanswift))
- Codex plan approval panels no longer duplicate
- Imported agents display the correct title immediately
- OpenCode surfaces invalid mode/model errors instead of hanging
- Archived worktrees stay hidden without flashing back into the list ([#640](https://github.com/getpaseo/paseo/pull/640))
- Web dropdown menus no longer resize unexpectedly
- The visible changes pane keeps in sync with the working tree diff
- Tool detail rows on the timeline are selectable again
- `paseo.json` parse errors in setup, teardown, and terminal actions now surface a clear error instead of failing silently
- Diff gutter line numbers were shifted one row out of alignment in some cases on web
- Streamed agent output reconciles cleanly when the timeline hydrates mid-turn ([#663](https://github.com/getpaseo/paseo/pull/663))
- Images in assistant messages show a loading spinner while they load and an "Image unavailable" fallback if they fail, instead of a blank space
- Isolated bottom sheet modals close and re-open without getting stuck

## 0.1.64 - 2026-04-28

### Added

- OpenCode now has a Full Access mode that auto-approves tool calls ([#595](https://github.com/getpaseo/paseo/pull/595) by [@tmih06](https://github.com/tmih06))
- OpenCode supports executable slash commands ([#597](https://github.com/getpaseo/paseo/pull/597) by [@tmih06](https://github.com/tmih06))

### Improved

- `@`-mention stays responsive on very large projects ([#600](https://github.com/getpaseo/paseo/pull/600) by [@yuruiz](https://github.com/yuruiz))

### Fixed

- Workspaces still load when `paseo.json` has a parse error

## 0.1.63 - 2026-04-28

### Added

- Project settings page with a built-in `paseo.json` editor
- Cold start restores your last open workspace
- Tool call badges have a button to open the referenced file directly
- Open the current branch on GitHub from a workspace's open menu ([#583](https://github.com/getpaseo/paseo/pull/583) by [@Myriad-Dreamin](https://github.com/Myriad-Dreamin))
- Enable or disable providers from Settings without editing config files
- Paseo prompts you to configure a worktree setup script when one is missing
- Choose whether the daemon shuts down when you close the desktop app

### Improved

- Provider settings and model selection have been redesigned
- Voice mode transcription endpoint is configurable for OpenAI-compatible providers ([#570](https://github.com/getpaseo/paseo/pull/570) by [@yuruiz](https://github.com/yuruiz))
- Adding a project no longer waits for GitHub PR status to load
- Startup splash screen is cleaner — just the logo with a subtle shimmer
- `paseo.json` setup and teardown accept a single command string, not just an array
- Archiving a worktree is instant instead of waiting for the backend to confirm
- Agent timelines and git diff lists no longer jump around while loading or streaming

### Fixed

- `paseo loop run` and `paseo run` now respect the `--provider` and `--model` flags ([#594](https://github.com/getpaseo/paseo/pull/594) by [@VincenzoRocchi](https://github.com/VincenzoRocchi))
- Pi provider shows up when only DeepSeek or other non-OpenAI/Anthropic/OpenRouter API keys are set
- Custom models from `additionalModels` and `profileModels` are honored when picking a default for new agents
- File preview line numbers stay on one line past line 99
- Cmd+Q on macOS quits the desktop app instead of leaving it running in the background
- Terminal sessions recover cleanly after rendering hiccups, including the initial resize for nvim
- Terminal protocol query responses no longer leak into the browser
- Assistant link color matches the theme again
- File links with line numbers (like `foo.ts:42`) open correctly from assistant messages
- Claude's Grep results show up in the search detail body
- Reopening a worktree lands under the right project
- Agents from disabled or unavailable providers stay visible in history
- New CLI agents now require a provider instead of failing silently
- Git diff headers no longer truncate
- Provider diagnostic modal scrolls on short screens
- Provider diagnostics show the real error and underlying child-process output instead of a generic message
- Archived workspaces no longer interfere with working-directory resolution
- Triple-click on a message no longer extends the selection into adjacent bubbles
- The packaged desktop app preserves your zsh prompt

## 0.1.62 - 2026-04-23

### Added

- Sidebar warning when your app and daemon versions drift apart, with a shortcut to settings

### Improved

- Workspaces appear in the sidebar immediately on startup instead of waiting for git registration

### Fixed

- Pull request status resolves correctly for PRs opened from forks
- Installing the paseo CLI from the macOS desktop app now works in packaged builds
- Agents launched from the desktop app no longer inherit Electron-only environment variables

## 0.1.61 - 2026-04-23

### Added

- `additionalModels` option in provider config lets you add or relabel models without replacing the full list — entries merge with runtime-discovered models (ACP) or your static `models` list. See the [Providers docs](https://paseo.sh/docs/providers)
- New [Providers docs page](https://paseo.sh/docs/providers) covering first-class providers and every custom provider config pattern in one place

### Improved

- Pi loads your installed extensions on startup so their models show up in the model picker
- Resizing the explorer sidebar no longer rerenders the rest of the workspace
- Images in assistant messages (both file paths and inline data URLs) persist as local attachments and open in the file pane

## 0.1.60 - 2026-04-22

### Added

- Scripts and services per worktree — define named commands in `paseo.json`, and long-running services get supervised with their own ports and nice proxy URLs like `http://web.my-app.localhost:6767`. See the [worktrees guide](https://paseo.sh/docs/worktrees)
- Launch scripts and services for a worktree directly from the workspace header
- New Setup tab in every workspace showing setup, teardown, and script progress live
- GitHub checks and PR reviews in the explorer sidebar, with a hover card for the full breakdown
- New worktree creation flow lets you pick a base branch or check out an existing GitHub pull request
- Attach GitHub issues and pull requests to an agent as part of its prompt context
- Pull request pane in the workspace sidebar
- Redesigned Settings screen with modular section navigation
- Per-host provider configuration — set providers, models, and credentials independently on each remote host
- Direct Pi integration replaces the ACP bridge, with faster streaming and fewer hiccups
- Beta release channel — opt in from Settings to receive beta desktop builds before they are promoted to stable
- New-workspace picker ranks branches by recency with fast search

### Improved

- Workspace and tab switching are dramatically faster on desktop and mobile — you can keep many workspaces open in parallel without lag
- Agent streams render more smoothly during heavy tool output
- App startup routes through a stable connection and lands on the right screen without flicker
- Provider refresh is reliable and no longer stalls on transient failures
- Git and GitHub state stay in sync with local changes like commits, branch switches, and pushes
- Composer attachments redesigned with a cleaner pill layout and an image lightbox
- In-app notifications route to whichever surface you're actually looking at
- Keyboard shortcuts keep working while Settings is open
- Escape reliably interrupts the active agent
- Checking out a pull request from a fork lands on an owner-prefixed branch so multiple forks don't collide
- `paseo ls` defaults to active agents; pass `-a` to include archived
- GitHub branch and PR picker loads faster — queries are deferred until the picker opens

### Fixed

- Composer textarea shrinks back down after sending on web
- New workspace drafts clear after submit instead of sticking around
- Replacing a running agent cleans up the previous one without leaving it behind
- Agent notifications no longer get swallowed by a backgrounded focused client
- Removed workspace folders disappear from the workspace list again
- Codex keeps fast mode after you approve a plan ([#526](https://github.com/getpaseo/paseo/pull/526) by [@therainisme](https://github.com/therainisme))
- Workspace tab focus is preserved across page refreshes
- Settings screen no longer pushes its header down with extra spacing
- Branch switcher title no longer overflows on narrow rows
- iOS image picker no longer leaves the screen unresponsive after cancelling
- Archiving a worktree recovers cleanly if a previous attempt was interrupted
- Images in agent messages with `~`-prefixed paths load instead of spinning forever
- Tool call blocks expand correctly on mobile while an agent is still streaming
- Timeline no longer stutters when catch-up and projected ranges overlap
- Codex no longer flashes idle when a replacement turn is in progress
- Branch state recovers correctly when a rebase is in progress
- Workspace hover card no longer clips near screen edges

## 0.1.59 - 2026-04-16

### Added

- Opus 4.7 in the Claude model picker, with a 1M-context variant
- Extra High reasoning effort for Opus 4.7, between High and Max

## 0.1.58 - 2026-04-16

### Added

- Markdown files render as formatted markdown in the file pane ([#427](https://github.com/getpaseo/paseo/pull/427) by [@aaronflorey](https://github.com/aaronflorey))
- Cmd+L (Ctrl+L on Windows/Linux) focuses the agent message input
- Provider models refresh on a freshness TTL; Settings shows last-updated time and any fetch errors ([#426](https://github.com/getpaseo/paseo/pull/426))
- `disallowedTools` option in provider config to block specific tools from an agent

### Improved

- Windows: agents launch reliably from npm `.cmd` shims, paths with spaces, and JSON config args — fixes `spawn EINVAL` startup errors ([#454](https://github.com/getpaseo/paseo/pull/454))
- OpenCode permission prompts include the requesting tool's context ([#398](https://github.com/getpaseo/paseo/pull/398) by [@aaronflorey](https://github.com/aaronflorey))
- OpenCode todo and compaction events render in the timeline ([#429](https://github.com/getpaseo/paseo/pull/429) by [@aaronflorey](https://github.com/aaronflorey))
- OpenCode sessions archive cleanly when closed ([#408](https://github.com/getpaseo/paseo/pull/408) by [@aaronflorey](https://github.com/aaronflorey))
- OpenCode slash commands recover from SSE timeouts ([#407](https://github.com/getpaseo/paseo/pull/407) by [@aaronflorey](https://github.com/aaronflorey))
- Paseo MCP tools work against archived agents, matching the CLI ([#423](https://github.com/getpaseo/paseo/pull/423))
- Native scrollbars match the active theme across all web views ([#399](https://github.com/getpaseo/paseo/pull/399) by [@ethersh](https://github.com/ethersh))

### Fixed

- Code file previews can be selected and copied on iOS ([#447](https://github.com/getpaseo/paseo/pull/447) by [@muzhi1991](https://github.com/muzhi1991))
- File preview no longer shows stale content when reopening the same file ([#411](https://github.com/getpaseo/paseo/pull/411) by [@muzhi1991](https://github.com/muzhi1991))
- File explorer reinitialises when the client reconnects after a page refresh ([#442](https://github.com/getpaseo/paseo/pull/442) by [@1996fanrui](https://github.com/1996fanrui))
- Generic ACP providers no longer receive duplicated command arguments ([#444](https://github.com/getpaseo/paseo/pull/444) by [@edvardchen](https://github.com/edvardchen))
- Workspace headers no longer show a branch icon for non-git workspaces
- Branch switcher layout is stable on mobile
- Model names no longer truncate mid-word in the picker rows
- Messages appear in the correct order after reconnecting on mobile
- Clearing agent attention no longer throws on timeout

## 0.1.56 - 2026-04-14

### Fixed

- Projects with empty git repositories (no commits yet) no longer crash the app on startup
- A single problematic project can no longer prevent the rest of your workspaces from loading

## 0.1.55 - 2026-04-14

### Added

- Provider profiles — define custom providers in your Paseo config that appear alongside built-ins. Override a built-in's binary, env, or models, or create entirely new providers. See the [configuration guide](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md)
- ACP agent support — add any ACP-compatible agent to Paseo with `extends: "acp"` in your provider config. No code changes needed
- Choose provider and model when creating scheduled agents
- Max reasoning effort option for Opus 4.6 models
- Cmd+, (Ctrl+, on Windows/Linux) opens settings

### Improved

- Git operations are dramatically faster — workspace status, PR checks, and branch data all use a shared cached snapshot service instead of shelling out to git on every request. Running 20+ workspaces simultaneously is now smooth
- Windows support — the daemon and CLI run natively on Windows with proper shell quoting, executable resolution, and path handling
- iPad and tablet layouts work correctly across all screen sizes
- IME composition (Chinese, Japanese, Korean input) no longer submits prematurely when pressing Enter

### Fixed

- Creating a worktree no longer briefly flashes it as a standalone project before placing it under the correct repository
- Worktree creation spinner stays visible throughout the process instead of disappearing on mouse-out
- Workspace navigation updates correctly when switching between workspaces in the same project
- Desktop workspace header alignment and model selector no longer overflow on narrow windows
- Loading indicators are visible in light mode

## 0.1.54 - 2026-04-12

### Added

- Inline image previews in agent messages — screenshots and images generated by agents render directly in the conversation instead of showing as raw markdown links

### Improved

- Paseo tools are no longer injected into agents by default — opt in from Settings when you need agent-to-agent orchestration
- Agent provider and mode are now resolved server-side, so CLI commands like `paseo run` use consistent defaults without client-side lookups

### Fixed

- Shift+Enter now correctly inserts a newline in agent terminal input instead of submitting
- Windows: MCP configuration is no longer mangled when spawning Claude agents
- Branch ahead/behind count no longer errors for branches with no remote tracking branch

## 0.1.53 - 2026-04-12

### Added

- Agents get Paseo tools automatically — every new agent gets access to terminals, schedules, worktrees, and other agents through MCP. Toggle it off in Settings under "Inject Paseo tools"
- Git pull — pull remote changes directly from the workspace header. Promoted to the primary action when your branch is behind origin
- Child agent notifications — parent agents are automatically notified when a child agent finishes, errors, or needs permission approval
- Agent reload — `paseo agent reload` restarts an agent's underlying process from the CLI
- Middle-click to close tabs on desktop
- Keyboard shortcut to cycle themes

### Improved

- Unavailable git actions now explain why in a toast instead of being silently greyed out
- Streaming markdown on mobile renders significantly faster
- Sidebar, branch switcher, and agent panel no longer re-render unnecessarily — noticeable on large workspaces
- Paseo tool calls in agent timelines show the Paseo logo and human-readable names
- Relay and pairing URLs are stripped from daemon logs

### Fixed

- Closed agent tabs no longer reappear after reconnecting
- Desktop notification badge counts match across all workspaces
- Host switcher status syncs correctly when switching between hosts

## 0.1.52 - 2026-04-10

### Added

- Theme selector — choose from six themes including Midnight, Claude, and Ghostty dark variants
- Branch switching — switch git branches directly from the workspace header, with automatic stash and restore for uncommitted changes
- Auto-download updates — desktop updates download silently in the background so they're ready to install when you are

### Fixed

- Layout now responds correctly when resizing the window or rotating a tablet — previously the app could get stuck in mobile layout on a large screen
- Terminal no longer causes massive memory spikes from snapshot thrashing during heavy output
- Typing in the terminal works reliably — special keys, Ctrl combos, and paste are handled natively by the terminal emulator
- Initializing agents no longer show a loading spinner as if they're running
- Reconnecting to a running agent now works even when session persistence is unavailable
- Error screens on desktop are now scrollable
- Model list refreshes in the background when you open the model selector
- Draft agent feature preferences (like thinking mode) are remembered across sessions

## 0.1.51 - 2026-04-09

### Added

- Image attachments for OpenCode — attach screenshots and images to OpenCode agent prompts
- WebStorm — added to the "Open in editor" list alongside Cursor, VS Code, and Zed
- Send behavior setting — choose whether pressing Enter while an agent is running interrupts immediately or queues your message

### Fixed

- Model selector no longer crashes on iPad
- Pairing now uses the correct hostname, fixing connection failures on some network setups
- OpenCode agents show the correct terminal state and refresh models reliably
- Follow-up messages to agents that just finished a turn now work correctly
- Commands now load properly for Pi agents
- Internal debug output no longer appears in Claude agent timelines
- QR scan screen cleaned up with simpler visuals

## 0.1.50 - 2026-04-07

### Added

- Context window meter — see how much of the context window your agent has used, with color thresholds at 70% and 90%. Works with Claude Code, Codex, and OpenCode
- Open in editor — jump from any workspace straight into Cursor, VS Code, Zed, or your file manager. Paseo remembers your choice
- Side-by-side diffs — toggle between unified and split-column diff views, with a whitespace visibility option
- Spoken messages — when using voice mode, agent speech now appears as regular messages in the conversation instead of raw tool output
- Plan actions — plan cards now show the actions your agent supports (e.g. "Implement", "Deny") instead of generic accept/reject buttons
- Background git fetch — ahead/behind counts in the Changes pane stay up to date automatically

### Improved

- Workspaces load instantly on connect instead of waiting for a full sync
- File explorer and diff pane remember which folders are expanded when you switch tabs
- Closing a workspace tab is now instant
- Settings shows a Refresh button for providers and displays error details inline
- Reload agent moved away from the close button to prevent accidental taps

### Fixed

- Voice mode no longer drifts into false speech detection during long sessions
- Garbled overlapping text on plan cards
- Changes pane could show stale diffs when working with git worktrees
- Restarting an agent quickly could crash the session
- Copilot no longer pauses for permission prompts in autopilot mode
- Connection and pairing dialogs now display correctly on tablets
- Orchestration errors from agents are now surfaced instead of silently lost
- Diff stats no longer reset to zero when reconnecting

## 0.1.49 - 2026-04-07

### Fixed

- Models and providers now load reliably on first connect instead of requiring a manual refresh
- Model picker only shows models from the agent's own provider, not every provider on the server
- Model lists stay consistent regardless of which screen you open first

## 0.1.48 - 2026-04-05

### Added

- Provider diagnostics — tap a provider in Settings to see binary path, version, model count, and status at a glance. Helps troubleshoot why an agent type isn't available
- Provider snapshot system — daemon now pushes real-time provider availability and model lists to the app, replacing the old poll-based approach. Models and modes update live as providers come online or go offline
- Codex question handling — Codex agents can now ask the user questions mid-session (e.g. "which file?") and receive answers inline, matching the Claude Code question flow
- Reload tab action — right-click a workspace tab to reload its agent list without restarting the app

### Improved

- Model selector redesigned — grouped by provider with status badges, search, and better touch targets on mobile
- Enter key now submits question card answers and confirms dictation, matching the expected keyboard flow
- Removed noisy agent lifecycle toasts that fired on every state change

### Fixed

- Desktop app now resolves the user's full login shell environment at startup, fixing tools like `codex`, `node`, `bun`, and `direnv` not being found when Paseo is launched from Finder or Dock. Terminals spawned by Paseo now inherit the same PATH and environment variables as a normal terminal session. Approach adapted from VS Code's battle-tested shell environment resolution
- Input field on running agent screens now correctly receives keyboard focus
- Mobile model selector alignment and sizing

## 0.1.47 - 2026-04-05

### Fixed

- Voice TTS in Electron — sherpa now requests copied buffers and the voice MCP bridge sets `ELECTRON_RUN_AS_NODE`, preventing "external buffers not allowed" crashes
- QR pairing in desktop — CLI JSON output parsing now tolerates Node deprecation warnings in stdout
- STT segment race condition — segment ID and audio buffer are snapshotted before the async transcription call, so rapid commits no longer interleave
- Per-host "Add connection" button removed — it blocked multi-host setups by scoping new connections to a single server

## 0.1.46 - 2026-04-04

### Fixed

- Voice activation in packaged builds — Silero VAD model is now copied out of the Electron asar archive so native code can read it
- App version sent in probe client hello so the daemon's version gate no longer hides Pi/Copilot from reconnected sessions
- `worktreeRoot` schema made backward-compatible for old clients and daemons that don't send the field
- Punycode deprecation warning (DEP0040) suppressed in CLI and desktop daemon entrypoints

## 0.1.45 - 2026-04-04

### Added

- Pi (pi.dev) agent provider — connect Pi as a new agent type with thinking levels and tool call support
- Copilot agent provider re-enabled after ACP compatibility fixes
- `paseo .` and `paseo <path>` open the desktop app with the given project, similar to `code .`
- Provider-declared features system — providers can expose dynamic toggles and selects that the app renders automatically. First consumer: Codex fast mode
- Codex plan mode — start agents in plan-only mode with a dedicated plan card UI for reviewing proposed changes before execution
- OpenCode custom agents and slash commands — user-defined agents from opencode.json now appear in the mode picker, and slash commands accept optional arguments
- Desktop Integrations settings — install the Paseo CLI and orchestration skills directly from the app without touching the terminal
- Daemon status dialog in desktop settings for quick health checks
- Auto-restart daemon on version mismatch — the desktop app detects when the running daemon is outdated and restarts it automatically
- Setup hint and paseo.sh link on the mobile welcome screen so new App Store users know what to do next

### Improved

- Desktop startup is faster — existing daemon connections are raced against bootstrap so the app is usable sooner
- Settings sections reordered for better grouping (integrations and daemon together)
- Sidebar projects and workspaces now persist across sessions, with a context menu to remove projects

### Fixed

- Sidebar crash when switching iOS theme (Unistyles/Reanimated interaction)
- Silero VAD crash caused by external buffer mode in CircularBuffer
- Bulk close now correctly archives stored agents instead of leaving orphans
- Pinned archived agents are no longer pruned when closing tabs
- OpenCode event stream starvation during slash command execution
- Duplicate workspaces when multiple git worktrees share the same root
- `gh` executable resolution for desktop users whose login shell sets a different PATH
- Agent creation timeout increased to 60s to handle slow first-launch scenarios
- Forward-compatible provider handling so older app clients don't break on new provider types
- Input event listener race condition in the web scrollbar hook
- Open-project screen content now vertically centered
- Website download page fetches the release version at runtime with asset validation, fixing stale links

## 0.1.44 - 2026-04-03

### Fixed

- Desktop app now stops the daemon cleanly before auto-update restarts
- Disabled claude-acp and copilot providers from the agent registry
- Keyboard focus scope resolution now checks multiple candidates for broader compatibility
- OpenCode interrupt now reaches correct terminal state parity with tool-call flows
- Shell injection, symlink escape, and pairing endpoint security hardening

## 0.1.43 - 2026-04-02

### Added

- Copilot agent support via ACP base provider — connect GitHub Copilot as a new agent type
- Searchable model favorites — quickly find and pin preferred models
- Slash command support for OpenCode agents

### Improved

- Refined model selector UX with better mobile sheet behavior
- Workspace status now uses amber alert styling for "needs input" state
- Themed scrollbar on message input for consistent styling

### Fixed

- Ctrl+C/V copy and paste now works correctly in the terminal on Windows and Linux
- Shell arguments with spaces are now properly quoted on Windows
- Claude models with 1M context support are now correctly reported

## 0.1.42 - 2026-04-01

### Fixed

- Fixed Claude Code failing to launch on Windows when installed to a path with spaces (e.g. `C:\Program Files\...`)

## 0.1.41 - 2026-04-01

### Fixed

- Fixed agent spawning on Windows — all providers (Claude, Codex, OpenCode) now use shell mode so npm shims and `.cmd` wrappers resolve correctly
- Fixed terminal creation on Windows defaulting to a Unix shell instead of `cmd.exe`
- Fixed path handling across the app to support Windows drive-letter paths (`C:\...`) and UNC paths (`\\...`)
- Fixed executable resolution on Windows to work with `nvm4w` and similar Node version managers
- Eliminated white flash on window resize in dark mode by setting the native window background color to match the theme
- Fixed titlebar drag region — replaced the fragile pointer-event approach with VS Code's proven static CSS `app-region: drag` pattern
- Fixed context menu for copy/paste across the desktop app
- Fixed shortcut rebinding UI to show held modifier keys and recognize additional keys (Tab, Delete, Home, End, Page Up/Down, Insert, F1–F12)
- Removed the 40-item cap on activity timeline output so long agent sessions display their full history

### Improved

- Improved light mode theming with dedicated workspace background, scrollbar handle colors, and lighter shadows
- Window controls overlay on Windows/Linux reduced from 48px to 29px height for a more compact titlebar

## 0.1.40 - 2026-04-01

### Added

- Workspace tabs can now be closed in batches

### Improved

- Provider model lists are now cached per server and provider, reducing redundant model lookups in the UI

### Fixed

- OpenCode reasoning content no longer appears duplicated as assistant text
- Daemon no longer crashes when a Codex binary is missing or fails to spawn
- Archive tab now correctly reconciles agent visibility after archiving
- File diff tracking in workspaces now works correctly on Linux
- iPad layout now renders correctly in desktop mode
- macOS auto-updater now correctly delivers both arm64 and x64 binaries — previously whichever architecture finished building last would overwrite the other's update manifest

## 0.1.39 - 2026-03-30

### Added

- **Terminal management from the CLI** — new `paseo terminal` command group lets you list, create, and interact with workspace terminals without leaving your terminal
- **Material file icons in the explorer** — the file explorer tree now shows language-specific icons (TypeScript, JSON, Markdown, etc.) so you can spot files at a glance

### Fixed

- Fixed iOS sidebar scroll flicker caused by redundant overflow clipping
- Centralized window controls padding into a shared hook, eliminating layout inconsistencies across platforms

## 0.1.38 - 2026-03-30

### Fixed

- Fixed daemon startup race where the app could time out connecting on first launch because the PID file advertised a listen address before the server was ready
- Fixed daemon log rotation losing startup traces — trace-level WebSocket logs no longer include full message payloads

## 0.1.37 - 2026-03-29

### Added

- Custom window controls on Windows and Linux — the native titlebar is replaced with overlay controls that match the app's design
- Desktop file logging with electron-log for easier debugging of daemon and app issues

### Fixed

- Fixed broken PATH propagation and Claude binary resolution on Windows
- Dictation errors now show a visible toast instead of failing silently

## 0.1.36 - 2026-03-27

### Fixed

- Fixed Windows drive-letter path handling across the codebase
- Fixed stale Nix hash with automatic lockfile-change detection

### Added

- Added metrics collection and terminal performance tests

## 0.1.35 - 2026-03-26

### Improved

- Faster app startup by redirecting to the welcome screen immediately and showing host connection status inline
- Codex file deletions now display correctly as removed lines in diffs
- OpenCode questions are now surfaced in the permission UI

### Fixed

- Fixed queued prompt dispatch after idle transition
- Replaced bash-only `mapfile` with a portable `while-read` loop in the chat script

### Added

- Added support for Nix and NixOS installation

## 0.1.34 - 2026-03-25

### Added

- Added `paseo archive` as a top-level alias for `paseo agent archive`
- Added the `PASEO_AGENT_ID` environment variable for Claude and Codex agents
- Added a redesigned command autocomplete with a detail card and dropdown styling
- Linked Android download surfaces to the Google Play Store

### Improved

- Autonomous turns now complete gracefully on interrupt instead of being canceled
- Thinking/model selection now always resolves to a real option instead of showing a generic Default choice
- Restored per-provider form preferences and removed the Auto model fallback
- Improved Codex activity logs with clearer tool-call summaries
- Reduced unnecessary re-renders in the agent panel and input area for smoother interaction
- Improved chat transcript readability

### Fixed

- Fixed `paseo send --no-wait` not taking effect
- Fixed stale abort results contaminating replacement turns after an interrupt
- Fixed Claude interrupt handling and autonomous wake reliability
- Fixed nested Claude Code session detection and provider availability checks
- Fixed agent input focus scoping across panels
- Fixed terminal snapshot ordering when subscribing
- Fixed `chat read --since` to accept message IDs
- Fixed keyboard pane focus syncing with the active panel
- Fixed assistant text selection on web
- Fixed archived-agent notifications still appearing in chat rooms
- Fixed the attach-images button interaction in the message composer
- Pruned wrong-platform native binaries from Electron desktop builds

## 0.1.33 - 2026-03-23

### Fixed

- Fixed the desktop app failing to reopen after closing on macOS — the daemon and agent processes were registering with Launch Services as instances of the main app, blocking subsequent launches
- Fixed dictation not working in the packaged desktop app — the microphone entitlement was missing from the hardened runtime configuration
- Fixed leaked Claude Code child processes when agents were closed — the SDK query stream was not being properly shut down
- The notification test button now surfaces errors instead of failing silently

## 0.1.32 - 2026-03-23

### Added

- Fully rebindable keyboard shortcuts with chord support — all shortcuts are now declarative with proper Cmd (Mac) vs Ctrl (Windows/Linux) separation
- Migrated the desktop app from Tauri to Electron, with macOS notarization, code signing, and Linux Wayland support
- Added line numbers and word-wrap toggle to file previews
- Added an archived agent callout with an unarchive button so you can restore agents directly from the chat view
- Added workspace kind indicators in the sidebar (e.g. worktree vs standalone)
- Expanded diff syntax highlighting to cover more languages
- Added status bar tooltips for project and agent status

### Improved

- Redesigned the mobile tab switcher as a compact header row with quick access to new agents and terminals
- Streamlined workspace creation — worktrees are now created inline with a single action instead of a multi-step flow
- Agent history now streams from disk on reconnect, so you see past messages immediately instead of a blank screen
- Automatic cleanup of stale workspaces: deleted worktree directories and fully-archived workspaces are pruned automatically
- After archiving a workspace, the app now redirects to the next available workspace instead of leaving you on a dead screen
- Reopening an archived agent tab now keeps it open instead of collapsing back to archived state
- Reduced unnecessary re-renders across the workspace screen, sidebar, and agent list for smoother scrolling and interaction
- Agent list no longer refreshes in the background when the screen is unfocused, saving resources
- Desktop key repeat now works correctly on macOS
- Desktop notifications on macOS are more reliable
- Daemon startup no longer blocks on model downloads
- Better error messages from the daemon — RPC errors now include the actual underlying details

### Fixed

- Fixed user messages appearing as assistant output in the timeline when messages contained structured content blocks
- Fixed archived workspace routing so navigating to an archived session no longer breaks the app
- Fixed Linux AppImage failing to launch on Wayland-only desktops
- Fixed desktop window drag coordinates being applied when they shouldn't be

## 0.1.30 - 2026-03-19

### Added

- Added terminal tabs, split pane controls, and drop previews for workspace layouts
- Added a combined model selector and agent mode visuals across key UI surfaces
- Added Open Graph metadata improvements for richer website sharing previews

### Improved

- Improved workspace navigation with better active-workspace tracking and keyboard-driven pane interactions
- Improved terminal scrollbar behavior, pane focus handling, and status bar/message input spacing
- Improved project picker path display and general workspace UI polish

### Fixed

- Fixed agent startup reliability by tightening PATH resolution and surfacing missing provider binaries in status
- Fixed workspace route syncing, drag hit areas, and git diff panel header styling regressions
- Fixed website mobile horizontal scrolling and ensured the workspace audio module builds during EAS installs

## 0.1.28 - 2026-03-15

### Added

- Added OpenCode build and plan modes
- Added website landing pages for Claude Code, Codex, and OpenCode

### Improved

- Improved the git action menu for more reliable repository actions
- Improved the mobile settings screen, workspace header actions, and welcome screen presentation
- Updated the website hero copy and added a sponsor callout section

### Fixed

- Fixed assistant file links so they open the correct workspace files from chat

## 0.1.27 - 2026-03-13

### Added

- Added voice runtime with new audio engine architecture for voice interactions
- Added Grep tool support in Claude tool-call mapping
- Added ability to open workspace files directly from agent chat messages
- Added desktop notifications via a custom native bridge

### Improved

- Improved image picker, markdown rendering, and UI interactions
- Improved shell environment detection using shell-env

### Fixed

- Fixed platform-specific markdown link rendering
- Fixed Linux AppImage CLI resource paths
- Fixed Codex replacement stream being killed by stale turn notifications

## 0.1.26 - 2026-03-12

### Added

- Added single-instance desktop behavior, Android APK download access, and refreshed splash screen styling
- Added bundled Codex and OpenCode binaries in the server so setup no longer depends on global installs
- Added Windows support with improved cross-platform shell execution

### Improved

- Improved desktop runtime behavior on Windows by suppressing console windows and defaulting app data to `~/.paseo`
- Added a Discord link to the website navigation

### Fixed

- Fixed desktop Claude agent startup from the managed runtime and rotated logs correctly on restart
- Fixed the home route to hide browser chrome when appropriate
- Fixed Expo Metro compatibility by updating the `exclusionList` import
- Fixed noisy shell output interfering with executable lookup
- Fixed Windows resource-path handling by stripping the extended-length path prefix

## 0.1.25 - 2026-03-11

### Fixed

- Fixed desktop app failing to start the built-in daemon on fresh macOS installs. The DMG was not notarized and code-signing stripped entitlements from the bundled Node runtime, causing Gatekeeper to block execution
- Fixed Linux AppImage build by restoring the AppImage bundle format and stripping CUDA dependencies from onnxruntime

## 0.1.24 - 2026-03-10

### Improved

- Improved command center keyboard navigation and new tab shortcut
- Simplified desktop release pipeline for faster and more reliable builds

## 0.1.21 - 2026-03-10

### Improved

- Improved desktop release reliability by fixing the Windows managed-runtime build path during GitHub Actions releases

### Fixed

- Fixed a desktop release CI failure caused by a Unix-only server build script on Windows runners
- Fixed server CI to build the relay dependency before running tests, restoring relay E2EE test coverage on clean runners
- Fixed a Claude redesign test that depended on the local Claude CLI being installed

## 0.1.20 - 2026-03-10

### Added

- Added workspace sidebar git actions with quick diff stats and archive controls
- Added refreshed website downloads and homepage presentation for desktop installs

### Improved

- Desktop release packaging now rebuilds and validates the bundled managed runtime during CI, improving installer reliability for macOS users
- Improved desktop and web stream rendering, settings polish, and React 19.1.4 compatibility

### Fixed

- Fixed Claude interrupt/restart regressions and strengthened managed-daemon smoke coverage for desktop releases

## 0.1.19 - 2026-03-09

### Added

- Added a draft GitHub release flow so maintainers can upload and review desktop and Android release assets before publishing the final release

## 0.1.18 - 2026-03-06

### Added

- Added a desktop `Mod+W` shortcut to close the current tab

### Improved

- New and newly selected terminals now take focus automatically so you can type immediately
- Kept newly created workspaces and projects in a more stable order in the sidebar
- Improved project naming for GitHub remotes and expanded project icon discovery to Phoenix `priv/static` assets
- Updated the website desktop download link to use the universal macOS DMG

### Fixed

- Restored automatic agent metadata generation for Claude runs

## 0.1.17 - 2026-03-06

### Added

- New workspace-first navigation model with workspace tabs, file tabs, and sortable tab groups
- Keyboard shortcuts for workspace and tab navigation, with shortcut badges in the sidebar
- Workspace-level archive actions with improved worktree archiving flow and context menu support
- In-chat task notifications rendered as synthetic tool-call events for clearer status tracking

### Improved

- Desktop builds now ship as a universal macOS binary (Apple Silicon + Intel)
- More reliable workspace routing and tab identity handling across refreshes and deep links
- Better sidebar drag-and-drop behavior with explicit drag handles and nested list interactions
- Smoother terminal/file rendering and WebGL-backed terminal performance improvements
- Stronger provider error surfacing and updated Claude model/runtime handling

### Fixed

- Fixed orphan workspace runs caused by non-canonical tab routes
- Fixed mobile terminal tab remount/routing restore issues
- Fixed agent metadata title/branch update reliability
- Fixed stream/timeline ordering and cursor synchronization issues in the app
- Fixed reversed edge-wheel scroll behavior in chat/tool stream views

## 0.1.16 - 2026-02-22

### Added

- Update the Paseo desktop app and local daemon directly from Settings
- Microphone and notification permission controls in Settings
- Thinking/reasoning mode — agents can use extended thinking when the provider supports it
- Autonomous run mode — let agents keep working without manual approval at each step
- `paseo wait` now shows a snapshot of recent agent activity while you wait

### Improved

- Smoother streaming with less UI flicker and scroll jumping during long agent runs
- Faster agent sidebar list rendering
- Archiving an agent now stops it first instead of archiving a half-running session
- Agent titles no longer reset when refreshing
- More reliable relay connections

### Fixed

- Fixed Claude background tasks desyncing the chat
- Fixed duplicate user messages appearing in the timeline
- Fixed a startup crash caused by an OpenCode SDK update
- Fixed spurious "needs attention" notifications from background agent activity

## 0.1.15 - 2026-02-19

### Added

- Added a public changelog page on the website so users can browse release notes

### Improved

- Redesigned the website get-started experience into a clearer two-step flow
- Simplified website GitHub navigation and changelog headings
- Improved app draft/new-agent UX with clearer working directory placeholder and empty-state messaging
- Enabled drag interactions in previously unhandled areas on the desktop draft screen
- Hid empty filter groups in the left sidebar

### Fixed

- Fixed archived-agent navigation by redirecting archived agent routes to draft
- Fixed duplicate `/rewind` user-message behavior

## 0.1.14 - 2026-02-19

### Added

- Added Claude `/rewind` command support
- Added slash command access in the draft agent composer
- Added `@` workspace file autocomplete in chat prompts
- Added support for pasting images directly into prompt attachments
- Added optimistic image previews for pending user message attachments
- Added shared desktop/web overlay scroll handles, including file preview panes

### Improved

- Improved worktree flow after shipping, including better merged PR detection
- Improved draft workflow by enabling the explorer sidebar immediately after CWD selection
- Improved new worktree-agent defaults by prefilling CWD to the main repository
- Improved desktop command autocomplete behavior to match combobox interactions
- Improved git sync UX by simplifying sync labels and only showing Sync when a branch diverges from origin
- Improved desktop settings and permissions UX on desktop
- Improved scrollbar visibility, drag interactions, tracking, and animation timing on web/desktop

### Fixed

- Fixed worktree archive/setup lifecycle issues, including terminal cleanup and archive timing
- Fixed worktree path collisions by hashing CWD for collision-safe worktree roots
- Fixed terminal sizing when switching back to an agent session
- Fixed accidental terminal closure risk by adding confirmation for running shell commands
- Fixed archive loading-state consistency across the sidebar and agent screen
- Fixed autocomplete popover stability and workspace suggestion ranking
- Fixed dictation timeouts caused by dangling non-final segments
- Fixed server lock ownership when spawned as a child process by using parent PID ownership
- Fixed hidden directory leakage in server CWD suggestions
- Fixed agent attention notification payload consistency across providers
- Fixed daemon version badge visibility in settings when daemon version data is unavailable

## 0.1.9 - 2026-02-17

### Improved

- Unified structured-output generation through a single shared schema-validation and retry pipeline
- Reused provider availability checks for structured generation fallback selection
- Added structured generation waterfall ordering for internal metadata and git text generation: Claude Haiku, then Codex, then OpenCode

### Fixed

- Fixed CLI `run --output-schema` to use the shared structured-output path instead of ad-hoc JSON parsing
- Fixed `run --output-schema` failures where providers returned empty `lastMessage` by recovering from timeline assistant output
- Fixed internal commit message, pull request text, and agent metadata generation to follow one consistent structured pipeline

## 0.1.8 - 2026-02-17

### Added

- Added a cross-platform confirm dialog flow for daemon restarts

### Improved

- Simplified local speech bootstrap and daemon startup locking behavior
- Updated website hero copy to emphasize local execution

### Fixed

- Fixed stuck "send while running" recovery across app and server session handling
- Fixed Claude session identity preservation when reloading existing agents
- Fixed combobox option behavior and related interactions
- Fixed desktop file-drop listener cleanup to avoid uncaught unlisten errors
- Fixed web tool-detail wheel event routing at scroll edges

## 0.1.7 - 2026-02-16

### Added

- Improved agent workspace flows with better directory suggestions
- Added iOS TestFlight and Android app access request forms on the website

### Improved

- Unified daemon startup behavior between dev and CLI paths for more predictable local runs
- Improved website app download and update guidance

### Fixed

- Prevented an initial desktop combobox `0,0` position flash
- Fixed CLI version output issues
- Hardened server runtime loading for local speech dependencies

## 0.1.6 - 2026-02-16

### Notes

- No major visible product changes in this patch release

## 0.1.5 - 2026-02-16

### Added

- Added terminal reattach support and better worktree terminal handling
- Added global keyboard shortcut help in the app
- Added sidebar host filtering and improved agent workflow controls

### Improved

- Improved worktree setup visibility by streaming setup progress
- Improved terminal streaming reliability and lifecycle handling
- Preserved explorer tab state so context survives navigation better

## 0.1.4 - 2026-02-14

### Added

- Added voice capability status reporting in the client
- Added background local speech model downloads with runtime gating
- Added adaptive dictation finish timing based on server-provided budgets
- Added relay reconnect behavior with grace periods and branch suggestions

### Improved

- Improved connection selection and agent hydration reliability
- Improved timeline loading with cursor-based fetch behavior
- Improved first-run experience by bootstrapping a default localhost connection
- Improved inline code rendering by auto-linkifying URLs

### Fixed

- Fixed Linux checkout diff watch behavior to avoid recursive watches
- Fixed stale relay client timer behavior
- Fixed unnecessary git diff header auto-scroll on collapse

## 0.1.3 - 2026-02-12

### Added

- Added CLI onboarding command
- Added CLI `--output-schema` support for structured agent output
- Added CLI agent metadata update support for names and labels
- Added provider availability detection with normalization of legacy default model IDs

### Improved

- Improved file explorer refresh feedback and unresolved checkout fallback handling
- Added better voice interrupt handling with a speech-start grace period
- Improved CLI defaults to list all non-archived agents by default
- Improved website UX with clearer install CTA and privacy policy access

### Fixed

- Fixed dev runner entry issues and sherpa TTS initialization behavior

## 0.1.2 - 2026-02-11

### Notes

- No major visible product changes in this patch release

## 0.1.1 - 2026-02-11

### Added

- Initial `0.1.x` release line
