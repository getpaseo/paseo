# CLAUDE.md

Paseo monitors and controls local AI coding agents from mobile, web, desktop, and CLI. Code stays on your machine.

## Guardrails

- **Never restart the main daemon on port `6767`** without permission. It hosts running agents, including yours.
- Repo dev commands use `.dev/paseo-home` on port `6768`. Packaged desktop and production daemons use `~/.paseo` on `6767`. See [docs/development.md](docs/development.md).
- **Never run the full test suite locally.** Run the specific file: `npx vitest run <file> --bail=1`. Trust CI for full suites. Never add auth checks to tests.
- **Rebuild workspace `dist` declarations before diagnosing cross-package type errors:** `npm run build:client` (protocol/client) or `npm run build:server` (highlight, relay, protocol, client, server, CLI).
- **Always use npm scripts** for checks and formatting (`oxlint` and `oxfmt`): `npm run typecheck`, `npm run lint`, `npm run format`, or `npm run format:check`. Pass file paths after `--` for targeted runs. Never invoke `oxfmt`, `oxlint`, or `eslint` directly.
- **Shipped `packages/server` code must use relative `.js` imports** (including type imports). `tsc` preserves `@server/*` aliases in output and production Node has no alias resolver.
- **Release branches:** merge normal PRs into `main`, even during a beta soak. Releases build in a short-lived workspace; see [release base and source](docs/release.md#release-base-and-source).
- **Protocol:** wire compatibility is mandatory both ways; new features gate on `server_info.features.*`; tag shims with `COMPAT(name)`. Read [docs/protocol-compatibility.md](docs/protocol-compatibility.md) before touching `packages/protocol`.
- **Routing:** read [docs/expo-router.md](docs/expo-router.md) before changing app routes, startup restore, or active workspace selection.
- **Daemon logs:** `$PASEO_HOME/daemon.log`.

## Platform gating and hover

Code is cross-platform by default. Import `isWeb`, `isNative`, and `getIsElectron` from [`packages/app/src/constants/platform.ts`](packages/app/src/constants/platform.ts) (`@/constants/platform`). Never compare `Platform.OS === "web"` locally or use `Platform.OS` for layout decisions.

| Need                                      | Gate                                                                |
| ----------------------------------------- | ------------------------------------------------------------------- |
| DOM APIs (`document`, `window`, `<div>`)  | `isWeb`                                                             |
| Native-only APIs (Haptics, push, camera)  | `isNative`                                                          |
| Electron bridge (dialogs, titlebar, etc.) | `getIsElectron()`                                                   |
| Phone vs tablet/desktop layout            | `useIsCompactFormFactor()` from `@/constants/layout`                |
| Hover-to-show UI                          | `isHovered \|\| revealsWithoutHover` via `useRevealsWithoutHover()` |
| iOS or Android only (rare)                | `Platform.OS === "ios"` / `"android"`                               |

Prefer Metro file extensions (`.web.*`, `.native.*`, `.electron.*` when `PASEO_WEB_PLATFORM=electron`) over large `if` blocks.

`onHoverIn`/`onHoverOut` do not fire on native iOS/iPad, and touch browsers like iPad Safari report `isWeb`. Track hover with the plain `View` pattern in [docs/hover.md](docs/hover.md) and keep actions visible when `revealsWithoutHover` is true.

## Docs index

"The docs" means `docs/` in this repo. Open what applies before editing that area:

- **Core & protocol:** [product](docs/product.md) (vision and admission bar), [glossary](docs/glossary.md) (UI labels), [architecture](docs/architecture.md) (cross-package invariants), [data-model](docs/data-model.md) (`paseo.db` SQLite and store rules), [agent-lifecycle](docs/agent-lifecycle.md) (residency, archive, queues), [timeline-sync](docs/timeline-sync.md) (owned history and gap recovery), [protocol-compatibility](docs/protocol-compatibility.md) (wire drift, RPC names, zod-aot), [connected-hosts](docs/connected-hosts.md), [permissions](docs/permissions.md), [hub](docs/hub.md), [mcp-server](docs/mcp-server.md), [relay-endpoint-security](docs/relay-endpoint-security.md).
- **Providers & plugins:** [providers](docs/providers.md) (plugin-first guidance), [custom-providers](docs/custom-providers.md) (`agents.providers` field details beyond public docs), [forge-providers](docs/forge-providers.md), [plugins](docs/plugins.md) (host rules).
- **App & UI:** [design](docs/design.md), [hover](docs/hover.md), [unistyles](docs/unistyles.md), [floating-panels](docs/floating-panels.md), [keyboard-shortcuts](docs/keyboard-shortcuts.md), [expo-router](docs/expo-router.md), [notifications](docs/notifications.md), [chat-timeline](docs/chat-timeline.md) (disclosure, scroll, streaming reveal), [running-indicators](docs/running-indicators.md), [markdown-renderer](docs/markdown-renderer.md), [mobile-panels](docs/mobile-panels.md), [explorer-sidebar](docs/explorer-sidebar.md), [terminal](docs/terminal.md) (worker, rendering, performance), [i18n](docs/i18n.md) (app and website translations).
- **Craft, QA & ops:** [coding-standards](docs/coding-standards.md), [testing](docs/testing.md), [qa](docs/qa.md), [mobile-testing](docs/mobile-testing.md), [browser-capture-harness](docs/browser-capture-harness.md), [development](docs/development.md), [android](docs/android.md), [release](docs/release.md).

## Writing docs

Code, types, and tests are the source of truth. Default to touching zero files in `docs/` on a feature, bug-fix, or refactor PR.

- Put only un-encodable gotchas, vision/philosophy, and operational runbooks in `docs/`.
- No code mirrors, file catalogs ("X lives in Y"), user tutorials (those belong in `public-docs/`), or QA artifacts (keep them in `.artifacts/` or PR attachments).
- Delete stale code-mirroring paragraphs instead of expanding them. Integrate, do not append. One fact, one doc.
- Load the `writing` skill before editing any doc.
