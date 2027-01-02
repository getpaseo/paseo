# Development

## Dev ports and `PASEO_HOME`

| Surface                                    | Default endpoint        | State directory     |
| ------------------------------------------ | ----------------------- | ------------------- |
| Packaged app / production daemon           | `127.0.0.1:6767`        | `~/.paseo`          |
| Checkout dev daemon (`npm run dev:server`) | `127.0.0.1:6768`        | `.dev/paseo-home`   |
| Windows dev (`npm run dev:win`)            | `localhost:6768`        | derived / temp home |
| Expo web (`npm run dev:app`)               | `http://localhost:8081` | uses dev daemon     |
| Desktop dev Expo (`npm run dev:desktop`)   | first free `8082-8089`  | scoped to dev root  |

In Paseo-managed worktrees, use the injected service environment rather than hardcoded root ports.

- Blank or whitespace-only `PASEO_HOME` counts as unset.
- `PASEO_DEV_SEED_HOME` and worktree seeding disable `agents.resumeOnStartup`, but copied agents still reference original provider sessions and working directories. Prompting one reaches that real session.
- `EXPO_PUBLIC_*` variables are inlined by Metro at bundle time. Change them in the shell starting Metro and re-bundle with `npx expo start -c`.

## Desktop dev caveats

- `PASEO_PORT` alone does not redirect Electron (desktop main defaults to `http://localhost:8081`). Set `EXPO_DEV_URL` explicitly when targeting a non-default Expo port.
- The desktop workspace script must `exec` the dev runner directly so `SIGHUP` reaches it without leaving an orphan holding the single-instance lock.
- Leave `webContents.setBackgroundThrottling(false)` off. The macOS compositor watchdog (`packages/desktop/src/window/compositor-watchdog/index.ts`) restarts the GPU process on stalls without pinning ProMotion displays at 120 Hz.
- On Wayland/ChromeOS, `showWindowWhenReady` (`packages/desktop/src/window/show-when-ready.ts`) works around `ready-to-show` never firing on hidden windows.

### Open a workspace by path

Desktop integrations can also select an exact remote worktree with
`paseo://h/<server-id>/open-workspace?path=<absolute-remote-path>`. Use the daemon's
stable `srv_...` ID and URL-encode the canonical absolute POSIX path. Paseo opens an existing workspace
whose recorded directory exactly matches the path. If none exists, Paseo asks before
registering the path as a project. This action never creates an agent. The link contains no
connection endpoint or credential. When the server ID is not saved, Paseo opens
the Remote SSH flow and applies the pending path only if the connection the user
approves reports that exact server ID.

On macOS, packaged builds with this handler list `open-workspace-v1` in the
`PaseoDesktopCapabilities` string array in the app's `Contents/Info.plist`.
Clients can check the target bundle before opening a workspace. Older and
custom builds may omit the declaration, so offer manual SSH setup in that case.

## Worktree scripts and `paseo.json`

Lifecycle commands (`worktree.setup`, `worktree.teardown`) run in `bash` on macOS/Linux and PowerShell `-NoProfile` on Windows. Use `node ./scripts/<name>.mjs` instead of POSIX syntax or `.sh` scripts.

`portScript` executes directly without a shell, so point it at a binary or shebang script rather than an inline command or pipeline.

## Built packages and Metro

Workspace imports resolve to compiled `dist/` output. Rebuild the producer before diagnosing cross-package type errors:

```bash
npm run build:client       # protocol -> client
npm run build:server-deps  # highlight -> relay -> protocol -> client -> plugin
npm run build:server       # server-deps -> server -> cli
npm run build:app-deps     # client, highlight, expo-two-way-audio, plugin
```

`packages/app/metro.config.cjs` disables Watchman intentionally; distro Watchman differences break production exports.

## Dependency patches and overrides

- `patches/*.patch` runs only when the package is listed in `scripts/postinstall-patches.mjs` (`patchedPackages`). Patch both `src/` (Metro) and `lib/` (Node/Vitest) so app bundles and tests agree.
- Declare tooling that peer-depends on `expo` or `react-native` in root `devDependencies`. npm ignores root `overrides` inside workspace-local `node_modules` (#7730).

## Dependency signature audit

`npm audit signatures` fetches `/-/npm/v1/attestations/<name>@<version>`, which Cloudflare caches for a year. An edge that cached the response before npm attached the publish attestation fails with `EMISSINGSIGNATUREKEY` even though the registry signature is valid.

Confirm by comparing `content-length`, `cf-ray` colo, and attestation count across regions. Fix by replacing the version or pinning a clean one in root `overrides`, then inspect `resolved` lines in `package-lock.json` after `npm install --package-lock-only`.

Use range-qualified overrides (`{ "semver@^5": "5.7.2" }`) inside a parent override so grandchildren on another major are not downgraded.

## iOS simulator preview service

- Open `${PASEO_URL}/.sim`, not `serve-sim`'s raw port (`:3100`, view-only).
- Simulator.app is hidden every 250 ms by design.
- If `xcrun simctl` reports `unable to find utility "simctl"`, run `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`.

## Playwright MCP and web deploys

- Do not use browser back/forward in Playwright MCP; click UI elements or call `browser_navigate` with the full URL.
- Do not add casual service-worker caching to the web app. Paseo is a live control surface, and stale cached code strands users.

## Quick pointers

```bash
npm run cli -- ls -a -g   # runs packages/cli/src/index.js against .dev/paseo-home
npm run typecheck         # always run after changes
sqlite3 -readonly "$PASEO_HOME/paseo.db" "SELECT record_json FROM agents WHERE id = '{agent-id}'"
```

The globally installed `paseo` binary on macOS symlinks into the packaged desktop app, not this checkout. Session transcripts live at `~/.claude/projects/{cwd-with-dashes}/{session-id}.jsonl` and `~/.codex/sessions/{YYYY}/{MM}/{DD}/rollout-{timestamp}-{session-id}.jsonl`.
