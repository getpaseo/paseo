# MCP Server

The MCP Server is for clients outside Paseo. Paseo's own agents use `/_internal/mcp/agents`. The user guide is [MCP](../public-docs/mcp.md#external-mcp-server).

## Exposure

A tunnel exposes only the dedicated loopback listener, never the daemon port. The daemon port also serves the web UI, `/ws` and the API.

## Authentication

- With bearer tokens or OAuth on, a bad or missing token never falls back to the default permissions.
- With both off, anyone who can reach the server gets the default permissions. Whoever turns them off, or opens a new address while they are off, must hold all of those permissions.
- A request cannot make OAuth metadata name an address the daemon does not already know.

## Tokens

- Tokens and approval codes store explicit permissions, never preset names, so a preset change does not widen them.
- A token row the daemon cannot read grants nothing. Never rewrite it.

## Signing key

Never replace a damaged OAuth signing key automatically. A new key signs every registered app out of the sign-in flow.
