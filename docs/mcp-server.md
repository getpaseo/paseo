# MCP Server

The MCP Server lets clients outside Paseo use Paseo's top-level tools over HTTP. The daemon runs its own HTTP listener and OAuth 2.1 authorization server, so sign-in requires no external accounts or third-party identity providers. Connected clients receive only the tool inputs and results allowed by their granted permissions, and enabling a tunnel or public URL routes requests through that endpoint.

Code lives in `packages/server/src/server/mcp-server/` (server), `packages/app/src/mcp-server/` (Settings and approval prompt), and `packages/protocol/src/mcp-server.ts` (wire schemas and access presets).

## Addresses

The MCP Server runs its own HTTP listener, separate from the daemon port (`:6767`) and separate from the internal agent bridge (`/_internal/mcp/agents`). The listener serves only `/mcp` and, while OAuth is on, the OAuth metadata and sign-in pages. It never serves the daemon WebSocket API or the web app.

```text
listener (always, while enabled)   http://127.0.0.1:6770/mcp      listenHost, port
+ tunnel (optional)                https://abc.tunnel.example/mcp any TunnelProvider
+ public URL (optional)            https://mcp.example.com/mcp    reverse proxy, own domain
```

All active addresses work at the same time. A tunnel adds an address without removing the local listener. Binding `0.0.0.0` or a LAN address exposes only the MCP Server listener, never the daemon port. The default port stays fixed at `6770` so reverse proxies and saved client configurations keep working across restarts.

While OAuth is enabled, each request resolves its origin against the allowlist built from these addresses (`internal/origins.ts`). OAuth metadata, the issuer, and the protected resource name that origin. The server checks `X-Forwarded-Host` first because tunnels rewrite `Host`, and accepts only hosts already on the allowlist. Any unknown host receives HTTP `421`.

If a tunnel rewrites `Host` and omits `X-Forwarded-Host`, the request resolves to the loopback origin, and OAuth discovery fails. Set the tunnel's public origin as `publicUrl` so the allowlist accepts it.

## Authentication

Two independent flags control authentication under `daemon.mcpServer.auth`:

- `oauth` (default `true`): Mounts `/.well-known/oauth-*` and `/oauth/*`, enforces the host allowlist, and accepts OAuth credentials.
- `bearerTokens` (default `true`): Accepts static Bearer credentials minted in Paseo.

When `oauth` and `bearerTokens` are both `false`, `/mcp` accepts unauthenticated requests with `defaultPermissions` (`[]` by default). In that mode, the server does not mount OAuth routes or enforce the `421` host allowlist.

## OAuth sign-in and approval

Client registration is stateless. The issued `client_id` holds the client name and redirect URIs, signed with an HMAC using `$PASEO_HOME/mcp-server/oauth-signing-key`. Redirect URIs must use `https` or loopback `http` without fragments or credentials. Loopback redirects match any port (RFC 8252).

Authorization requires PKCE with `S256`. Authorization codes expire after 60 seconds and are spent on the first exchange attempt, even if it fails. Issued access tokens are long-lived Bearer credentials with no refresh tokens. Revoking the credential is the only way to end access.

`/oauth/authorize` opens an in-memory pending sign-in and renders a waiting page with a verification code such as `123-456`. Every connected Paseo client with `access.manage` sees the sign-in through `mcp_server.access.list` and prompts the owner with the app name, the redirect host, and the same code. The owner chooses an access preset and approves or denies.

Pending sign-ins expire after 3 minutes, with at most 20 open at once and 5 per IP per minute. When no Paseo app is open to prompt, the owner can generate a one-time approval code (`XXXXX-XXXXX`, valid for 10 minutes, up to 10 open) in Settings and enter it on the browser sign-in page. Submitting an approval code directly creates a session without using the 20-slot pending queue. Five wrong attempts lock that sign-in.

## Access and presets

Credentials store explicit permissions, never preset names, so expanding a preset does not widen existing grants. The presets are Read-only, Orchestrate, and Full (`MCP_SERVER_PERMISSION_PRESETS`). The granting session must already hold every permission it grants, as described in [permissions](permissions.md).

Each MCP request builds an MCP server holding only the top-level tools allowed by its granted permissions. This tool catalog does not depend on `daemon.tools.enabled`. Tools routed to [connected hosts](connected-hosts.md) carry the credential's permissions, not the daemon owner's.

`/mcp` rejects any request carrying an `Origin` header with HTTP `403`, even when authentication is off, so browser pages cannot call `/mcp` directly.
