# MCP Server

The MCP Server gives clients outside Paseo, such as Claude Code, Codex, or a script, Paseo's top-level tools over HTTP. It is off by default. Each client uses a Bearer token with its own permissions, or the owner turns tokens off and every client gets the default permissions.

Code lives in `packages/server/src/server/mcp-server/` (server), `packages/app/src/mcp-server/` (Settings and setup guides), and `packages/protocol/src/mcp-server.ts` (wire schemas and access presets). The public guide is [public-docs/mcp.md](../public-docs/mcp.md#connect-other-mcp-clients).

## Addresses

The MCP Server runs its own HTTP listener, separate from the daemon port (`:6767`) and from the agent bridge (`/_internal/mcp/agents`). The listener serves only `/mcp` and answers `404` everywhere else. It never serves the daemon WebSocket API or the web app.

```text
listener (always, while enabled)   http://127.0.0.1:6770/mcp       listenHost, port
+ tunnel (optional)                https://abc.tunnel.example/mcp  any TunnelProvider
+ public URL (optional)            https://mcp.example.com/mcp     reverse proxy, own domain
```

All active addresses work at the same time. A tunnel adds an address without removing the local listener. Binding `0.0.0.0` or a LAN address exposes only the MCP Server listener, never the daemon port. The default port stays at `6770` so reverse proxies and saved client configurations keep working across restarts.

The public URL must use `https`, or `http` for a loopback host, because tokens cross it. A saved URL that fails this check, for example one edited into `config.json` by hand, is ignored and logged.

`/mcp` refuses any request that carries an `Origin` header with `403`, even with tokens off, so a web page cannot call it from a browser.

## Authentication

`daemon.mcpServer.auth.bearerTokens` (default `true`) decides how a request gets its permissions.

- **Tokens on.** Only a valid token grants anything. A missing, unknown, revoked, or expired token gets `401`. It never falls back to the default permissions.
- **Tokens off.** Every request gets `defaultPermissions` (`[]` by default). A presented token is ignored, so it neither widens nor narrows the defaults. Saved tokens stay and apply again when tokens are turned back on.

New auth settings take effect after the addresses a change removes have closed. A tunnel can take seconds to close, and until then it serves under the old settings.

Turning tokens off, or opening a new address while they are off, hands the default permissions to anyone who can reach the listener. Whoever makes that change must hold every default permission. Network settings need `tunnel.manage`, and authentication settings need `access.manage`.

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

## Retired `/mcp/agents` URL

Outside clients once called the agent bridge on the daemon port at `/mcp/agents`. A `POST` there now gets `410 Gone` with a JSON body that points to Settings → MCP Server. Claude Code shows the body of a `410`. It replaces the body of a `404` with its own message. Codex shows only `HTTP response error`, so the public guide gives Codex users the steps to move. The route is tagged `COMPAT(retiredAgentMcpRoute)`.
