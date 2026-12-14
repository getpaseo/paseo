# MCP Server

The MCP Server gives clients outside Paseo, such as Claude Code, Codex, or a script, Paseo's top-level tools over HTTP. It is off by default. Each client uses a Bearer token with its own permissions, or the owner turns tokens off and every client gets the default permissions.

Code lives in `packages/server/src/server/mcp-server/` (server), `packages/app/src/mcp-server/` (Settings and setup guides), and `packages/protocol/src/mcp-server.ts` (wire schemas and access presets). The public guide is [public-docs/mcp.md](../public-docs/mcp.md#connect-other-mcp-clients).

## Addresses and tunnel isolation

External MCP mounts directly on the daemon's HTTP server at `POST /mcp` (for example `http://127.0.0.1:6767/mcp`). On the main daemon server, `/mcp/agents` aliases the exact same External MCP handler (`COMPAT(legacyExternalMcpPath)`) for older client configurations while internal agents use `/_internal/mcp/agents`. The daemon's own `daemon.listen` address decides which local and LAN interfaces accept these routes.

```text
daemon port (while enabled)        http://127.0.0.1:6767/mcp       daemon.listen (/mcp/agents aliases /mcp)
+ tunnel (optional)                https://abc.tunnel.example/mcp  any TunnelProvider (/mcp only)
+ public URL (optional)            https://mcp.example.com/mcp     reverse proxy, own domain
```

All active addresses work at the same time. When MCP Server is disabled, `/mcp` and `/mcp/agents` return `404`. When enabled, non-`POST` requests return `405` with `Allow: POST`.

On the main daemon server, `/mcp` and `/mcp/agents` mount after `isHostnameAllowed` (DNS-rebinding protection) and before the global CORS middleware, `mountWebUi`, and `createRequireBearerMiddleware`. This gives three guarantees:

- Requests carrying an `Origin` header receive `403` before global CORS runs, even when tokens are off, so browser pages cannot call `/mcp` or `/mcp/agents`.
- Both paths use MCP Server authentication rather than the daemon password or `local-credential`.
- When disabled, `GET /mcp` and `GET /mcp/agents` return `404` instead of falling through to the web UI SPA.

When both MCP Server and a tunnel provider are enabled, the daemon starts an internal loopback-only HTTP server on `127.0.0.1:0` (OS-assigned ephemeral port, hidden from config, protocol, and UI) mounting only the shared External MCP handler at `/mcp`. `TunnelManager` exposes that ephemeral port (`id: "mcp-server"`, `slug: "paseo-mcp"`), so the public tunnel can reach `/mcp` and gets JSON `404` on every other path (including `/mcp/agents`), never exposing the web UI, `/ws`, `/api/*`, or `/_internal/*`. When no tunnel is active, no second HTTP listener runs.

The public URL must use `https`, or `http` for a loopback host, because tokens cross it. A saved URL that fails this check, for example one edited into `config.json` by hand, is ignored and logged. Reverse proxies forwarding to the main daemon port must also be permitted by `daemon.hostnames`.

## Authentication

`daemon.mcpServer.auth.bearerTokens` (default `true`) decides how a request gets its permissions.

- **Tokens on.** Only a valid token grants anything. A missing, unknown, revoked, or expired token gets `401`. It never falls back to the default permissions.
- **Tokens off.** Every request gets `defaultPermissions` (`[]` by default). A presented token is ignored, so it neither widens nor narrows the defaults. Saved tokens stay and apply again when tokens are turned back on.
- **Tunnel guard.** A public tunnel cannot run without tokens. Configuring `tunnelProviderId` while `bearerTokens` is `false`, or turning `bearerTokens` off while `tunnelProviderId` is set, is refused.

New auth settings take effect after any removed tunnel exposure and ephemeral listener have closed. A tunnel can take seconds to close, and until then it serves under the old settings.

Turning tokens off, or opening a new address while they are off, hands the default permissions to anyone who can reach `/mcp`. Whoever makes that change must hold every default permission. Network settings need `tunnel.manage`, and authentication settings need `access.manage`.

## Tokens

A token reads `pmcp_<id>_<secret>`: a 16-hex-character ID and a 43-character base64url secret. The daemon returns it once, from `mcp_server.tokens.create`, and keeps only the SHA-256 hash of the secret. Verification compares hashes with `timingSafeEqual`.

Tokens live in `$PASEO_HOME/paseo.db`, in the `mcp_server_credentials` table of the `mcp_server` schema module (see [data model](data-model.md#daemon-database)). Settings stay in `config.json` under `daemon.mcpServer`.

- **Limit.** A daemon keeps at most 200 tokens. The count and insert run in one write transaction.
- **Last use.** `last_used_at` is for display. The daemon writes it at most once a minute per token, and each write sends `mcp_server.access.changed`.
- **Rows it cannot read.** A row naming a permission this daemon does not know, or with malformed JSON, grants nothing and does not appear in the list. The daemon never rewrites it.
- **Names.** SQLite text ends at a NUL byte, so a token name containing one is refused.

## Access and presets

Tokens store explicit permissions, never preset names, so expanding a preset does not widen existing tokens. The presets are Read-only, Orchestrate, and Full (`MCP_SERVER_PERMISSION_PRESETS`). The session that creates a token must hold every permission it grants, as described in [permissions](permissions.md).

Each request builds an MCP server holding only the top-level tools its permissions allow. This catalog does not depend on `daemon.tools`. Tools meant only for Paseo's own agents, such as heartbeats, voice, and browser tools, never appear. Tools routed to [connected hosts](connected-hosts.md) carry the token's permissions, not the daemon owner's.
