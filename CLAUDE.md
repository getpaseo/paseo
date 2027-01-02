# CLAUDE.md

Paseo monitors and controls local AI coding agents from mobile, web, desktop, and CLI.

## Guardrails

- **Never restart the main daemon (`6767`)** without permission; it hosts running agents, including yours.
- Dev uses `.dev/paseo-home` (`6768`); desktop and prod use `~/.paseo` (`6767`). See [docs/development.md](docs/development.md).
- **Never run the full test suite locally.** Run single files: `npx vitest run <file> --bail=1`. Never add auth checks to tests.
- **Cross-package type errors:** rebuild `dist` declarations first: `npm run build:client` (protocol, client) or `npm run build:server` (highlight, relay, protocol, client, server, CLI).
- **Formatting/lint (`oxlint`, `oxfmt`):** use `npm run typecheck`, `npm run lint`, `npm run format`, `npm run format:check` (file paths after `--`). Never call `oxfmt`, `oxlint`, or `eslint` directly.
- **Shipped `packages/server` imports:** use relative `.js` imports (including type imports); `tsc` keeps `@server/*` and Node has no alias resolver.
- **Releases:** merge normal PRs into `main`; see [release base and source](docs/release.md#release-base-and-source).
- **Protocol:** keep wire compatibility both ways, gate features on `server_info.features.*`, tag shims `COMPAT(name)`. Read [docs/protocol-compatibility.md](docs/protocol-compatibility.md) before touching `packages/protocol`.
- **Routing:** read [docs/expo-router.md](docs/expo-router.md) before changing routes, startup restore, or workspace selection.
- **Daemon logs:** `$PASEO_HOME/daemon.log`.

## Platform gating and hover

Default is cross-platform. Import `isWeb`, `isNative`, and `getIsElectron` from [`packages/app/src/constants/platform.ts`](packages/app/src/constants/platform.ts) (`@/constants/platform`). Never compare `Platform.OS === "web"` or gate layout on `Platform.OS`.

| Need                    | Gate                                                              |
| ----------------------- | ----------------------------------------------------------------- |
| DOM (`window`, tags)    | `isWeb`                                                           |
| Native APIs             | `isNative`                                                        |
| Electron bridge         | `getIsElectron()`                                                 |
| Phone vs tablet/desktop | `useIsCompactFormFactor()` (`@/constants/layout`)                 |
| Hover-to-show UI        | `isHovered \|\| revealsWithoutHover` (`useRevealsWithoutHover()`) |
| iOS or Android only     | `Platform.OS === "ios"` / `"android"`                             |

Prefer `.web.*`, `.native.*`, and `.electron.*` (`PASEO_WEB_PLATFORM=electron`) over large `if` blocks. `onHoverIn`/`onHoverOut` fail on native iOS/iPad, and iPad Safari reports `isWeb`; use the `View` pattern in [docs/hover.md](docs/hover.md).

## Docs index

"The docs" means `docs/`. Read what applies before editing:

- **Core & protocol:** [product](docs/product.md), [glossary](docs/glossary.md), [architecture](docs/architecture.md), [data-model](docs/data-model.md), [agent-lifecycle](docs/agent-lifecycle.md), [timeline-sync](docs/timeline-sync.md), [protocol-compatibility](docs/protocol-compatibility.md) (RPC names, zod-aot), [connected-hosts](docs/connected-hosts.md), [permissions](docs/permissions.md), [hub](docs/hub.md), [mcp-server](docs/mcp-server.md), [relay-endpoint-security](docs/relay-endpoint-security.md).
- **Providers & plugins:** [providers](docs/providers.md), [custom-providers](docs/custom-providers.md), [forge-providers](docs/forge-providers.md), [plugins](docs/plugins.md).
- **App & UI:** [design](docs/design.md), [hover](docs/hover.md), [unistyles](docs/unistyles.md), [floating-panels](docs/floating-panels.md), [keyboard-shortcuts](docs/keyboard-shortcuts.md), [expo-router](docs/expo-router.md), [notifications](docs/notifications.md), [share intake](docs/share-intake.md), [chat-timeline](docs/chat-timeline.md) (scroll, reveal), [running-indicators](docs/running-indicators.md), [markdown-renderer](docs/markdown-renderer.md), [mobile-panels](docs/mobile-panels.md), [explorer-sidebar](docs/explorer-sidebar.md), [terminal](docs/terminal.md) (worker, rendering, perf), [i18n](docs/i18n.md) (app and website).
- **Craft, QA & ops:** [coding-standards](docs/coding-standards.md), [testing](docs/testing.md) (policy, ad-hoc daemon), [qa](docs/qa.md), [mobile-testing](docs/mobile-testing.md), [browser-capture-harness](docs/browser-capture-harness.md), [development](docs/development.md), [android](docs/android.md), [release](docs/release.md).

## Writing docs

Code, types, and tests are the source of truth; default to zero edits in `docs/`. Put only un-encodable gotchas, philosophy, and runbooks in `docs/` — no code mirrors, file catalogs, user tutorials (`public-docs/`), or QA artifacts (`.artifacts/`). Delete stale paragraphs instead of expanding them; integrate, never append; one fact, one doc. Load `writing` before editing any doc.
