# External MCP

External MCP lets apps outside Paseo, such as Claude, ChatGPT, Cursor, or a bot, use Paseo's top-level tools over MCP. The daemon is both the MCP server and the OAuth 2.1 authorization server. Nothing leaves the owner's machines: no accounts, no third-party sign-in, no relay.

Code: `packages/server/src/server/external-mcp/` (server), `packages/app/src/external-mcp/` (Settings → External MCP and the approval prompt), `packages/protocol/src/external-mcp.ts` (wire schemas and access presets).

## Addresses

External MCP runs its own HTTP listener. It never shares the daemon's port, and it serves only `/mcp`, the OAuth endpoints, and the sign-in pages, never the daemon API or the app.

```text
listener (always, while enabled)   http://127.0.0.1:6770/mcp     listenHost, port
+ tunnel (optional)                https://abc.tunnel.example/mcp  any TunnelProvider
+ public URL (optional)            https://mcp.example.com/mcp     reverse proxy, own domain
```

All addresses work at the same time. A tunnel only adds one. Binding `0.0.0.0` or a LAN address exposes the listener directly over plain HTTP, so bearer tokens and tool calls cross that network unencrypted. That is the owner's choice and nothing blocks it. The default port is fixed so a reverse proxy or saved app config keeps working across restarts.

A public URL must use `https://`. Only `localhost`, `127.0.0.1`, and `[::1]` may use `http://`, because that traffic never leaves the computer. A public URL in the configuration file that breaks this rule counts as unset, and the daemon log says why.

The listener resolves each request's origin against the allowlist built from the listener and public URL (`internal/origins.ts`). OAuth metadata, the issuer, and the protected resource all name that origin. `X-Forwarded-Host` is tried first because reverse proxies rewrite `Host`, but only a value already on the allowlist is accepted. A request for any other host gets `421`. Never derive the issuer from a header that is not on the allowlist: a spoofed host would mint tokens for an attacker's issuer.

A tunnel does not reach the listener. External MCP opens a second socket on `127.0.0.1` with a free port, exposes that port through the tunnel, and answers every request on it as the tunnel's public origin. Tunnels that rewrite `Host` and send no `X-Forwarded-Host` work without a public URL, and a request that names another host on the tunnel socket still gets the tunnel origin, never one taken from its headers.

A Cloudflare quick tunnel ends TLS at Cloudflare and forwards each request to the tunnel socket, so bearer tokens and tool payloads pass through Cloudflare in transit, the same as through any reverse proxy.

## Sign-in

- **Registration** is stateless. The client ID carries the client's name and redirect URIs, signed with an HMAC under `$PASEO_HOME/external-mcp/oauth-signing-key`. The daemon stores nothing per client. Deleting that key forgets every registered client.
- **Redirects** must be `https` or loopback `http`, without fragments or credentials. HTTPS redirects match exactly. Loopback redirects ignore the port (RFC 8252), because native apps pick a free port per sign-in.
- **PKCE S256** is required. Codes live 60 seconds and are spent by the first exchange, even a failed one.
- **Tokens** are long-lived bearer tokens with no refresh tokens. Revoking the credential is the only way to end one.
- **Unreadable credentials** stop External MCP. If `credentials.json` or the signing key fails to load, for example after a downgrade drops a permission, the listener reports an error and nothing writes the file, so the stored grants survive until a daemon that can read them starts.

Errors before the redirect URI is verified show a page; later ones redirect back to the app with `error`, `state`, and `iss`.

## Approval

`/oauth/authorize` does not ask the browser for anything. It opens a pending sign-in and sends the browser to a waiting page that shows a verification code like `123-456`. Every Paseo client with `access.manage` gets the sign-in through `external_mcp.access.list` and prompts the owner with the app name, the redirect host, and the same code. The owner picks an access preset and approves or denies. The waiting page refreshes and hands the browser back to the app.

Pending sign-ins live in memory for 3 minutes, at most 20 at a time. A browser that reloads `/oauth/authorize` with the same client and PKCE challenge gets the sign-in it already opened instead of a new slot.

When no Paseo client is nearby, the owner creates a one-time approval code (`XXXXX-XXXXX`, 10 minutes, at most 10 open) in Paseo, and the browser enters it on the sign-in page. Codes are 50 random bits and need no waiting slot, so wrong guesses lock nothing. Anyone who reaches the listener can fill the 20 slots; when they are full, `/oauth/authorize` shows the code page instead, and the owner can still let a real app in with a code.

The sign-in pages carry no scripts. Their CSP leaves out `form-action` on purpose: browsers apply it to the redirect that follows the code form, which would block the hand-off back to the app.

## Access

A credential stores explicit permissions, never a preset name, so a preset that grows does not widen old grants. The presets are Read-only, Orchestrate, and Full (`EXTERNAL_MCP_PERMISSION_PRESETS`). The granting session must already hold every permission it grants; see [permissions](permissions.md).

An MCP request gets a fresh MCP server that holds only the tools the credential's permissions allow. It holds top-level tools only, never agent-scoped or plugin tools. While the daemon's Enable tools switch is off, the server lists no tools. Tools routed to [connected hosts](connected-hosts.md) carry the credential's permissions, not the owner's.

`/mcp` refuses any request with an `Origin` header. MCP apps call from servers, and a browser page must never reach a bearer-token endpoint.
