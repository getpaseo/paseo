---
title: Configuration reference
description: Complete schema for config.json, paseo.json, live-reload behavior, and environment variables.
nav: Configuration
order: 72
category: References
---

# Configuration reference

Complete schema for daemon configuration (`config.json`), per-project configuration (`paseo.json`), live-reload behavior, and environment variables. For setup workflows and CLI editing commands, see [Configuration](/docs/configuration).

For editor autocompletion and validation in `config.json`, set `$schema` to `https://paseo.sh/schemas/paseo.config.v1.json`.

## config.json {#configjson}

Stored at `$PASEO_HOME/config.json` (`~/.paseo/config.json` by default). The daemon validates `config.json` strictly on load and rejects unknown keys.

### Top-level fields {#top-level-fields}

| Key                         | Type                                                                                           | Default                  | Description                                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `$schema`                   | `string`                                                                                       | —                        | Optional JSON Schema URL for editor validation.                                                                                     |
| `version`                   | `1`                                                                                            | `1`                      | Schema version marker.                                                                                                              |
| `app.baseUrl`               | `string`                                                                                       | `"https://app.paseo.sh"` | Base URL used for pairing links and app redirects.                                                                                  |
| `providers.local.modelsDir` | `string`                                                                                       | `$PASEO_HOME/models`     | Directory where local speech models are stored.                                                                                     |
| `pluginRegistries`          | `Record<string, { authorization: string }>`                                                    | —                        | Authentication headers keyed by custom plugin registry origin.                                                                      |
| `pluginsEnabled`            | `boolean`                                                                                      | `false`                  | Master switch that enables or disables plugins on the host. Cannot be set to `false` while any enabled plugin has `required: true`. |
| `plugins`                   | `Record<string, { source: "directory", path: string, enabled?: boolean, required?: boolean }>` | `{}`                     | Installed plugin sources keyed by plugin ID (`^[a-z][a-z0-9-]*$`).                                                                  |

### daemon {#daemon}

| Key                                        | Type                 | Default                                        | Description                                                                                                                                                   |
| ------------------------------------------ | -------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon.listen`                            | `string`             | `"127.0.0.1:6767"`                             | Primary listen address, or a comma-separated list of TCP `host:port` addresses. A Unix socket or named pipe path is always a single address.                  |
| `daemon.hostnames`                         | `true \| string[]`   | —                                              | Allowed `Host` header values (`true` allows any host; leading `.` matches subdomains). Replaces the deprecated `daemon.allowedHosts` alias.                   |
| `daemon.trustedProxies`                    | `true \| string[]`   | `["loopback"]`                                 | Express `trust proxy` setting for `X-Forwarded-*` headers. Set `true` only when the final trusted proxy overwrites client-supplied forwarded headers.         |
| `daemon.tools.enabled`                     | `boolean`            | `true`                                         | Inject Paseo built-in tools into launched agents. Replaces deprecated `daemon.mcp.enabled` and `daemon.mcp.injectIntoAgents`.                                 |
| `daemon.tools.groups.orchestration`        | `boolean`            | `true`                                         | Enable orchestration tools for agents.                                                                                                                        |
| `daemon.tools.groups.schedules`            | `boolean`            | `true`                                         | Enable schedule and heartbeat tools for agents.                                                                                                               |
| `daemon.tools.groups.changeRequests`       | `boolean`            | `true`                                         | Enable change-request (PR/MR) tools for agents.                                                                                                               |
| `daemon.tools.groups.browser`              | `boolean`            | `false`                                        | Enable browser automation tools for agents. Replaces deprecated `daemon.browserTools.enabled`.                                                                |
| `daemon.usage.enabled`                     | `boolean`            | `true`                                         | Enable host-wide plan usage discovery and vendor checks.                                                                                                      |
| `daemon.notifications.forceHidePreviews`   | `boolean`            | `false`                                        | Hide previews on every mobile push from this daemon, even when a device requests full previews.                                                               |
| `daemon.git.maxProcessesPerSecond`         | `number`             | `64`                                           | Positive integer limit on Git processes started per second.                                                                                                   |
| `daemon.git.maxProcessConcurrency`         | `number`             | `8`                                            | Positive integer limit on concurrent Git processes.                                                                                                           |
| `daemon.autoArchiveAfterMerge`             | `boolean`            | `false`                                        | Automatically archive safe worktree workspaces after their branch is merged.                                                                                  |
| `daemon.enableTerminalAgentHooks`          | `boolean`            | `false`                                        | Install and report terminal agent activity hooks for supported providers.                                                                                     |
| `daemon.appendSystemPrompt`                | `string`             | `""`                                           | Extra text appended to the system prompt of launched agents.                                                                                                  |
| `daemon.terminalProfiles`                  | `TerminalProfile[]`  | Built-in defaults                              | Named terminal launch commands. Each item accepts `{ id, name, command, args?, icon? }`. An explicit `[]` removes built-in defaults.                          |
| `daemon.agentProfiles`                     | `AgentProfile[]`     | —                                              | Named agent launch bundles. Each item accepts `{ id, name, provider, icon?, color?, model?, modeId?, thinkingOptionId?, options?, systemPrompt?, notes? }`.   |
| `daemon.cors.allowedOrigins`               | `string[]`           | `["https://app.paseo.sh"]`                     | Allowed CORS origins for browser requests.                                                                                                                    |
| `daemon.relay.enabled`                     | `boolean`            | `false` (new homes)                            | Enable outbound connection to the Paseo relay. Older homes that omitted this field at startup retain legacy enabled-by-default behavior until set explicitly. |
| `daemon.relay.requireProtectedSecurity`    | `boolean`            | `true`                                         | Admit only relay clients that negotiate protected endpoint security (replay protection). Set `false` only for legacy relay clients.                           |
| `daemon.relay.endpoint`                    | `string`             | `"relay.paseo.sh:443"`                         | Relay server `host:port` used by the daemon.                                                                                                                  |
| `daemon.relay.publicEndpoint`              | `string`             | `daemon.relay.endpoint`                        | Relay `host:port` advertised to connecting clients in pairing data.                                                                                           |
| `daemon.relay.useTls`                      | `boolean`            | `true` for default endpoint, `false` otherwise | Use TLS when the daemon connects to `daemon.relay.endpoint`.                                                                                                  |
| `daemon.relay.publicUseTls`                | `boolean`            | `daemon.relay.useTls`                          | Advertise TLS for `daemon.relay.publicEndpoint` to connecting clients.                                                                                        |
| `daemon.auth.password`                     | `string`             | —                                              | Bcrypt hash (`$2a$`, `$2b$`, or `$2y$`) protecting network HTTP and WebSocket access. Manage with `paseo daemon set-password`.                                |
| `daemon.mcpServer.enabled`                 | `boolean`            | `false`                                        | Serve Paseo tools over HTTP at `/mcp` for external MCP clients.                                                                                               |
| `daemon.mcpServer.tunnelProviderId`        | `string \| null`     | `null`                                         | Tunnel provider ID used to expose `/mcp` over HTTPS. Requires `auth.bearerTokens` or `auth.oauth` to stay `true`.                                             |
| `daemon.mcpServer.publicUrl`               | `string \| null`     | `null`                                         | Public URL for a reverse proxy or custom domain in front of `/mcp`.                                                                                           |
| `daemon.mcpServer.auth.bearerTokens`       | `boolean`            | `true`                                         | Accept Bearer tokens created in Paseo. When both `bearerTokens` and `oauth` are `false`, `/mcp` accepts unauthenticated requests with `defaultPermissions`.   |
| `daemon.mcpServer.auth.oauth`              | `boolean`            | `false`                                        | Accept OAuth 2.1 sign-ins approved from a connected device.                                                                                                   |
| `daemon.mcpServer.auth.defaultPermissions` | `DaemonPermission[]` | —                                              | Permissions granted to unauthenticated `/mcp` requests when both `bearerTokens` and `oauth` are `false`.                                                      |

### worktrees {#worktrees}

| Key                                 | Type     | Default                 | Description                                                                                                                                          |
| ----------------------------------- | -------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktrees.root`                    | `string` | `$PASEO_HOME/worktrees` | Root directory for newly created Paseo-managed worktrees. Supports `~`; relative paths resolve against `PASEO_HOME`.                                 |
| `worktrees.servicePorts.range`      | `string` | Dynamic OS port         | Inclusive TCP port range `"<start>-<end>"` within `1-65535` for workspace service allocation.                                                        |
| `worktrees.servicePorts.portScript` | `string` | —                       | Executable command that prints one available TCP port on stdout. At least one of `range` or `portScript` is required when `servicePorts` is present. |

### agents {#agents}

| Key                                      | Type                                                                     | Default             | Description                                                                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `agents.providers`                       | `Record<string, ProviderOverride>`                                       | —                   | Built-in provider overrides and custom provider definitions. See [Custom providers](/docs/providers/custom).                              |
| `agents.idleRuntimeCleanup`              | `boolean`                                                                | `true`              | Release resumable idle agent runtimes after one hour of inactivity.                                                                       |
| `agents.resumeOnStartup`                 | `boolean`                                                                | `false`             | Automatically resume interrupted agents when the daemon starts.                                                                           |
| `agents.resumePrompt`                    | `string`                                                                 | `"Resume working."` | Prompt sent to agents resumed by `agents.resumeOnStartup`.                                                                                |
| `agents.catalogRefreshTimeoutMs`         | `number`                                                                 | Provider default    | Positive integer timeout (ms, max `2147483647`) for refreshing provider model catalogs.                                                   |
| `agents.metadataGeneration.providers`    | `Array<{ provider: string, model?: string, thinkingOptionId?: string }>` | `[]` (Automatic)    | Ordered list of models for generating workspace titles, branch names, commit messages, and PR text. Empty or omitted uses Automatic mode. |
| `agents.metadataGeneration.instructions` | `string`                                                                 | —                   | Host-wide instructions applied to all generated metadata. Per-project `paseo.json` instructions take precedence when they conflict.       |
| `agents.skills.selection`                | `{ mode: "all" } \| { mode: "custom", skills: string[] }`                | `{ mode: "all" }`   | Controls which discovered agent skills are enabled on the host.                                                                           |

### features {#features}

| Key                                         | Type                  | Default                    | Description                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | --------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `features.dictation.enabled`                | `boolean`             | `false`                    | Enable voice dictation.                                                                                                                                                                                                                                                                                                                 |
| `features.dictation.stt`                    | `SpeechSttConfig`     | —                          | Dictation speech-to-text config. Local: `{ provider: "local", model?, language? }`. OpenAI: `{ provider: "openai", apiKey?, baseUrl?, model?, language?, confidenceThreshold? }`.                                                                                                                                                       |
| `features.voiceMode.enabled`                | `boolean`             | `false`                    | Enable interactive voice mode.                                                                                                                                                                                                                                                                                                          |
| `features.voiceMode.llm.provider`           | `string`              | —                          | Agent provider ID used by voice mode.                                                                                                                                                                                                                                                                                                   |
| `features.voiceMode.llm.model`              | `string`              | —                          | Model ID used by voice mode.                                                                                                                                                                                                                                                                                                            |
| `features.voiceMode.stt`                    | `SpeechSttConfig`     | —                          | Voice-mode speech-to-text config (same shape as `features.dictation.stt`).                                                                                                                                                                                                                                                              |
| `features.voiceMode.turnDetection.provider` | `"local" \| "openai"` | —                          | Turn-detection provider for voice mode.                                                                                                                                                                                                                                                                                                 |
| `features.voiceMode.tts`                    | `SpeechTtsConfig`     | —                          | Voice-mode text-to-speech config. Local: `{ provider: "local", model?, speakerId?, speed? }`. OpenAI-compatible: `{ provider: "openai", apiKey?, baseUrl?, model?, voice? }` (custom non-OpenAI `baseUrl` required here or via `OPENAI_TTS_BASE_URL` / `OPENAI_BASE_URL`; hosted `api.openai.com` TTS was discontinued on Jan 6, 2027). |
| `features.webUi.enabled`                    | `boolean`             | `false` (`true` in Docker) | Serve the bundled browser web client from the daemon HTTP server.                                                                                                                                                                                                                                                                       |
| `features.webUi.distDir`                    | `string`              | Bundled web UI             | Directory containing static web UI assets. Relative paths resolve against `PASEO_HOME`.                                                                                                                                                                                                                                                 |

### log {#log}

| Key                        | Type                                                           | Default                    | Description                                                                       |
| -------------------------- | -------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------- |
| `log.console.level`        | `"trace" \| "debug" \| "info" \| "warn" \| "error" \| "fatal"` | `"info"`                   | Minimum log level for console output.                                             |
| `log.console.format`       | `"json" \| "pretty"`                                           | `"json"`                   | Console output format.                                                            |
| `log.file.level`           | `"trace" \| "debug" \| "info" \| "warn" \| "error" \| "fatal"` | `"info"`                   | Minimum log level for file output when `log.file` is configured.                  |
| `log.file.path`            | `string`                                                       | `"$PASEO_HOME/daemon.log"` | Log file path. Relative paths resolve against `PASEO_HOME`.                       |
| `log.file.rotate.maxSize`  | `string`                                                       | `"10m"`                    | Maximum size of a log file before rotation.                                       |
| `log.file.rotate.maxFiles` | `number`                                                       | `3`                        | Positive integer number of rotated log files to retain alongside the active file. |
| `log.level`                | `LogLevel`                                                     | —                          | Legacy global log level fallback for console and file sinks.                      |
| `log.format`               | `"json" \| "pretty"`                                           | —                          | Legacy console format fallback.                                                   |

## Reloadable vs restart-required settings {#reloadable-settings}

Running `paseo reload` (or `paseo daemon config set`) validates the entire `config.json` before applying changes. It returns three path lists:

- `appliedPaths`: changes applied immediately to the running daemon.
- `restartRequiredPaths`: persisted changes that take effect after `paseo daemon restart`.
- `overrideControlledPaths`: persisted changes blocked by deployment environment variables or legacy supervisor flags.

### Applied live by `paseo reload` {#applied-live-by-paseo-reload}

- `daemon.auth.password` (unless controlled by `PASEO_PASSWORD`)
- `daemon.listen` — adding or removing extra TCP listeners after the first address
- `daemon.tools.enabled` and `daemon.tools.groups.{orchestration,schedules,changeRequests,browser}`
- `daemon.relay.enabled` and `daemon.relay.requireProtectedSecurity`
- `daemon.usage.enabled`
- `daemon.notifications.forceHidePreviews`
- `daemon.git.maxProcessesPerSecond` and `daemon.git.maxProcessConcurrency`
- `daemon.autoArchiveAfterMerge`
- `daemon.enableTerminalAgentHooks`
- `daemon.appendSystemPrompt`
- `daemon.hostnames`, `daemon.cors.allowedOrigins`, and `daemon.trustedProxies`
- `daemon.agentProfiles` and `daemon.terminalProfiles`
- `agents.providers`
- `agents.idleRuntimeCleanup`
- `agents.resumeOnStartup` and `agents.resumePrompt`
- `agents.catalogRefreshTimeoutMs`
- `agents.metadataGeneration`
- `agents.skills.selection`
- `features.dictation.*` and `features.voiceMode.*`
- `app.baseUrl`
- `pluginsEnabled`

### Require restart (`paseo daemon restart`) {#require-restart}

- `daemon.listen` — changing the first (primary) listen address
- `daemon.relay.endpoint`, `daemon.relay.publicEndpoint`, `daemon.relay.useTls`, and `daemon.relay.publicUseTls`
- `daemon.mcpServer.*` (managed live via MCP Server settings and RPCs; direct `config.json` edits require a restart)
- `worktrees.*` (`worktrees.root`, `worktrees.servicePorts`)
- `features.webUi.*` (`enabled`, `distDir`)
- `log.*`
- `providers.local.modelsDir`
- `pluginRegistries` and `plugins` entries (use plugin CLI commands for live install, enable, disable, or reload)

## paseo.json {#paseojson}

Project-level configuration stored as `paseo.json` at the repository root. The file must be a regular file of at most 256 KiB (262,144 bytes). For new worktrees, Paseo keeps the `paseo.json` checked out in the worktree if present, and otherwise copies `paseo.json` from the source working directory.

### Schema {#paseojson-schema}

| Key                                             | Type                                        | Default                         | Description                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | ------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktree.setup`                                | `string \| string[]`                        | `[]`                            | Command or ordered list of commands run when a new worktree is created.                                                                                                                                                                                             |
| `worktree.teardown`                             | `string \| string[]`                        | `[]`                            | Command or ordered list of commands run before a Paseo-managed worktree is removed on archive.                                                                                                                                                                      |
| `worktree.teardownTimeoutMs`                    | `number`                                    | `60000`                         | Positive integer timeout (ms, max `2147483647`) for worktree teardown commands. Invalid values fall back to `60000`.                                                                                                                                                |
| `worktree.terminals`                            | `Array<{ name?: string, command: string }>` | `[]`                            | Terminals opened automatically when a new worktree finishes setup.                                                                                                                                                                                                  |
| `worktree.servicePorts.range`                   | `string`                                    | Host setting or dynamic OS port | Inclusive TCP port range `"<start>-<end>"` (`1-65535`) for this project's service scripts. Overrides `worktrees.servicePorts` in `config.json`.                                                                                                                     |
| `worktree.servicePorts.portScript`              | `string`                                    | —                               | Command that prints one TCP port on stdout (10 s timeout, 1 KiB max output). Invoked without a shell with arguments `[scriptName, workspaceId, branchName, cwd]` and env vars `PASEO_SCRIPTNAME`, `PASEO_WORKSPACE_ID`, `PASEO_BRANCH_NAME`, `PASEO_WORKTREE_PATH`. |
| `scripts.<name>.type`                           | `"script" \| "service"`                     | `"script"`                      | `"script"` runs to completion; `"service"` is a long-running process that may bind a port.                                                                                                                                                                          |
| `scripts.<name>.command`                        | `string`                                    | Required                        | Shell command executed for this script or service.                                                                                                                                                                                                                  |
| `scripts.<name>.port`                           | `number`                                    | Dynamically allocated           | Optional fixed TCP port for a `type: "service"` script. Ignored for plain scripts.                                                                                                                                                                                  |
| `metadataGeneration.title.instructions`         | `string`                                    | —                               | Replaces Paseo's default style instructions for workspace titles.                                                                                                                                                                                                   |
| `metadataGeneration.branchName.instructions`    | `string`                                    | —                               | Replaces Paseo's default style instructions for worktree branch names.                                                                                                                                                                                              |
| `metadataGeneration.commitMessage.instructions` | `string`                                    | —                               | Replaces Paseo's default style instructions for commit messages.                                                                                                                                                                                                    |
| `metadataGeneration.pullRequest.instructions`   | `string`                                    | —                               | Replaces Paseo's default style instructions for pull request titles and bodies.                                                                                                                                                                                     |

`paseo.json` has no `healthcheck` key. Running `service` scripts with a port are TCP-probed automatically every 3 seconds and report `healthy` or `unhealthy`.

### Injected script and worktree environment variables {#injected-script-and-worktree-env}

| Variable                     | Available in                                          | Value                                                                                                                   |
| ---------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `HOST`                       | Service scripts                                       | `"127.0.0.1"` when the daemon listens on loopback, `"0.0.0.0"` otherwise.                                               |
| `PASEO_PORT`                 | Service scripts                                       | Allocated or configured TCP port for the current service.                                                               |
| `PASEO_URL`                  | Service scripts                                       | Local URL (`http://localhost:<port>`) for the current service.                                                          |
| `PASEO_SERVICE_<NAME>_PORT`  | Service scripts                                       | Port for each peer service in the workspace (`<NAME>` is uppercased with non-alphanumeric characters collapsed to `_`). |
| `PASEO_SERVICE_<NAME>_URL`   | Service scripts                                       | Local URL (`http://localhost:<port>`) for each peer service in the workspace.                                           |
| `PASEO_SOURCE_CHECKOUT_PATH` | Worktree setup, teardown, and terminals               | Absolute path to the repository's primary checkout directory.                                                           |
| `PASEO_WORKTREE_PATH`        | Worktree setup, teardown, terminals, and `portScript` | Absolute path to the worktree directory.                                                                                |
| `PASEO_BRANCH_NAME`          | Worktree setup, teardown, terminals, and `portScript` | Branch name for the worktree (empty string when detached).                                                              |
| `PASEO_WORKTREE_PORT`        | Worktree setup, teardown, and terminals               | Allocated base port for the worktree when assigned.                                                                     |
| `PASEO_SCRIPTNAME`           | `servicePorts.portScript`                             | Script name requesting a port.                                                                                          |

## Environment variables {#environment-variables}

### Daemon and CLI targeting {#daemon-and-cli-targeting}

| Variable         | Scope          | Description                                                                                                                                                                                                                           |
| ---------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PASEO_HOME`     | Daemon and CLI | Paseo home directory (default `~/.paseo`). Overridden by `--home`.                                                                                                                                                                    |
| `PASEO_HOST`     | CLI            | Target daemon address or URI (for example `127.0.0.1:6767` or `tcp://host:6767`). Overridden by `--host`.                                                                                                                             |
| `PASEO_PASSWORD` | Daemon and CLI | On foreground daemon launches, plaintext password hashed at startup (overrides `daemon.auth.password`; whitespace-only values are rejected). On CLI commands, fallback password when the host URI has no `password=` query parameter. |

### Deployment daemon overrides {#deployment-daemon-overrides}

Active under foreground `paseo daemon run`, Docker, and direct supervisor launches. Managed `paseo daemon start` and Desktop launches strip these variables so `config.json` stays authoritative.

| Variable                             | Overrides / behavior                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                               | Fallback TCP port for `127.0.0.1:<PORT>` when neither `--listen`, `PASEO_LISTEN`, nor `daemon.listen` is set.              |
| `PASEO_LISTEN`                       | Overrides `daemon.listen`.                                                                                                 |
| `PASEO_HOSTNAMES`                    | Appends comma-separated entries to `daemon.hostnames` (`true` allows any host). Replaces deprecated `PASEO_ALLOWED_HOSTS`. |
| `PASEO_CORS_ORIGINS`                 | Appends comma-separated origins to `daemon.cors.allowedOrigins`.                                                           |
| `PASEO_TRUSTED_PROXIES`              | Overrides `daemon.trustedProxies` (`true`, `false`, or comma-separated proxy list).                                        |
| `PASEO_APP_BASE_URL`                 | Overrides `app.baseUrl`.                                                                                                   |
| `PASEO_RELAY_ENABLED`                | Overrides `daemon.relay.enabled` (`true`/`false`/`1`/`0`/`yes`/`no`/`on`/`off`).                                           |
| `PASEO_RELAY_ENDPOINT`               | Overrides `daemon.relay.endpoint`.                                                                                         |
| `PASEO_RELAY_PUBLIC_ENDPOINT`        | Overrides `daemon.relay.publicEndpoint`.                                                                                   |
| `PASEO_RELAY_USE_TLS`                | Overrides `daemon.relay.useTls`. Non-boolean values fail startup rather than downgrading TLS.                              |
| `PASEO_RELAY_PUBLIC_USE_TLS`         | Overrides `daemon.relay.publicUseTls`. Non-boolean values fail startup.                                                    |
| `PASEO_WEB_UI_ENABLED`               | Overrides `features.webUi.enabled`.                                                                                        |
| `PASEO_WEB_UI_DIST_DIR`              | Overrides `features.webUi.distDir`.                                                                                        |
| `PASEO_PLUGIN_REGISTRY`              | Overrides the default plugin registry URL (`https://plugins.paseo.sh`).                                                    |
| `PASEO_GIT_MAX_PROCESSES_PER_SECOND` | Overrides `daemon.git.maxProcessesPerSecond`.                                                                              |
| `PASEO_GIT_MAX_PROCESS_CONCURRENCY`  | Overrides `daemon.git.maxProcessConcurrency`. Replaces deprecated `PASEO_GIT_CONCURRENCY`.                                 |
| `PASEO_LOG_CONSOLE_LEVEL`            | Overrides `log.console.level`.                                                                                             |
| `PASEO_LOG_CONSOLE_FORMAT`           | Overrides `log.console.format` (`json` or `pretty`).                                                                       |
| `PASEO_LOG_FILE_LEVEL`               | Overrides `log.file.level`.                                                                                                |
| `PASEO_LOG_FILE_PATH`                | Overrides `log.file.path`.                                                                                                 |
| `PASEO_LOG_FILE_ROTATE_SIZE`         | Overrides `log.file.rotate.maxSize` in daemon config resolution.                                                           |
| `PASEO_LOG_FILE_ROTATE_COUNT`        | Overrides `log.file.rotate.maxFiles` in daemon config resolution.                                                          |
| `PASEO_LOG_ROTATE_SIZE`              | Fallback rotation max file size for the daemon supervisor when `log.file.rotate.maxSize` is unset (default `"10m"`).       |
| `PASEO_LOG_ROTATE_COUNT`             | Fallback rotation file count for the daemon supervisor when `log.file.rotate.maxFiles` is unset (default `3`).             |
| `PASEO_LOG_LEVEL`, `PASEO_LOG`       | Legacy global log level overrides (`PASEO_LOG_LEVEL` takes precedence over `PASEO_LOG`).                                   |
| `PASEO_LOG_FORMAT`                   | Legacy console log format override.                                                                                        |
| `MCP_DEBUG`                          | Set to `1` to enable verbose internal MCP debug logging.                                                                   |

### Speech and voice {#speech-and-voice}

| Variable                                    | Overrides / behavior                                                                                                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PASEO_DICTATION_ENABLED`                   | Overrides `features.dictation.enabled`.                                                                                                                                                                      |
| `PASEO_DICTATION_STT_PROVIDER`              | Overrides `features.dictation.stt.provider` (`local` or `openai`).                                                                                                                                           |
| `PASEO_DICTATION_LOCAL_STT_MODEL`           | Overrides the local dictation STT model ID.                                                                                                                                                                  |
| `PASEO_DICTATION_LANGUAGE`                  | Overrides dictation STT language (also fallback for voice STT language).                                                                                                                                     |
| `PASEO_VOICE_MODE_ENABLED`                  | Overrides `features.voiceMode.enabled`.                                                                                                                                                                      |
| `PASEO_VOICE_LLM_PROVIDER`                  | Overrides `features.voiceMode.llm.provider`.                                                                                                                                                                 |
| `PASEO_VOICE_STT_PROVIDER`                  | Overrides `features.voiceMode.stt.provider` (`local` or `openai`).                                                                                                                                           |
| `PASEO_VOICE_TTS_PROVIDER`                  | Overrides `features.voiceMode.tts.provider` (`local` or `openai`).                                                                                                                                           |
| `PASEO_VOICE_TURN_DETECTION_PROVIDER`       | Overrides `features.voiceMode.turnDetection.provider` (`local` or `openai`).                                                                                                                                 |
| `PASEO_VOICE_LOCAL_STT_MODEL`               | Overrides the local voice-mode STT model ID.                                                                                                                                                                 |
| `PASEO_VOICE_LOCAL_TTS_MODEL`               | Overrides the local voice-mode TTS model ID.                                                                                                                                                                 |
| `PASEO_VOICE_LOCAL_TTS_SPEAKER_ID`          | Overrides `features.voiceMode.tts.speakerId` for local TTS.                                                                                                                                                  |
| `PASEO_VOICE_LOCAL_TTS_SPEED`               | Overrides `features.voiceMode.tts.speed` for local TTS.                                                                                                                                                      |
| `PASEO_VOICE_LANGUAGE`                      | Overrides voice-mode STT language.                                                                                                                                                                           |
| `PASEO_LOCAL_MODELS_DIR`                    | Overrides `providers.local.modelsDir`.                                                                                                                                                                       |
| `STT_MODEL`                                 | Overrides OpenAI STT model ID (defaults to `"gpt-transcribe"` on `api.openai.com`, or `"whisper-1"` on custom base URLs).                                                                                    |
| `STT_CONFIDENCE_THRESHOLD`                  | Overrides OpenAI STT confidence threshold.                                                                                                                                                                   |
| `TTS_MODEL`                                 | Overrides OpenAI-compatible TTS model ID (default `"tts-1"`).                                                                                                                                                |
| `TTS_VOICE`                                 | Overrides OpenAI-compatible TTS voice (default `"alloy"`).                                                                                                                                                   |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`         | Fallback OpenAI API key and base URL when neither site config nor endpoint-specific variables are set. Not inherited by a custom `baseUrl` saved in `config.json`; custom URLs may omit the key.             |
| `OPENAI_STT_API_KEY`, `OPENAI_STT_BASE_URL` | Fallback OpenAI STT API key and base URL when not saved in `config.json`. Not inherited by a saved custom `baseUrl`; custom URLs may omit the key.                                                           |
| `OPENAI_TTS_API_KEY`, `OPENAI_TTS_BASE_URL` | Fallback API key and base URL for OpenAI-compatible TTS when not saved in `config.json`. Hosted `api.openai.com` TTS is discontinued, so TTS requires a custom non-OpenAI URL; custom URLs may omit the key. |

### Hub CLI {#hub-cli}

| Variable            | Description                                                                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PASEO_HUB_URL`     | Hub origin for `paseo hub` commands when no command origin or `--hub` flag is passed (default `https://hub.paseo.sh` if no stored login is active). |
| `PASEO_HUB_API_KEY` | API key for `paseo hub` commands when `--api-key` is not passed (overrides stored login credentials).                                               |

### Injected runtime context {#injected-runtime-context}

Set automatically by the daemon in launched agent processes and workspace terminals.

| Variable                      | Set in                                       | Description                                                                                                                                                     |
| ----------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PASEO_AGENT_ID`              | Agent processes                              | ID of the running agent session. Used by CLI commands such as `paseo run`, `paseo send`, `paseo schedule`, and `paseo heartbeat` to identify the calling agent. |
| `PASEO_WORKSPACE_ID`          | Agent processes, terminals, and `portScript` | ID of the workspace owning the agent or terminal.                                                                                                               |
| `PASEO_TERMINAL_ID`           | Workspace terminals                          | ID of the workspace terminal session. Used by terminal activity hooks and process cleanup.                                                                      |
| `PASEO_ACTIVITY_TOKEN`        | Workspace terminals                          | Per-terminal token authenticating terminal activity hook callbacks to the daemon.                                                                               |
| `PASEO_TERMINAL_ACTIVITY_URL` | Workspace terminals                          | Local daemon endpoint receiving terminal activity hook events.                                                                                                  |
| `PASEO_HOOK_CLI`              | Workspace terminals                          | Resolved path to the `paseo` CLI binary invoked by installed terminal agent hooks.                                                                              |
