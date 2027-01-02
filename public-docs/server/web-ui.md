---
title: Self-hosted web UI
description: Serve the Paseo web app from your own daemon and reach it over your LAN, VPN, reverse proxy, or tunnel.
nav: Self-hosted web UI
order: 64
category: Server
---

# Self-hosted web UI

The Paseo daemon can serve the browser web app from the same address it uses for the API. You do not need the hosted app at [app.paseo.sh](https://app.paseo.sh). Point a browser at your daemon to get the full UI connected to your agents on infrastructure you control.

The web app ships inside the daemon package, so the served UI always matches your daemon version with no separate build or version skew to manage.

## Enable the web UI

The bundled web UI is disabled by default. Enable it in `config.json`, then restart the daemon if it is already running (or start it if stopped):

```bash
paseo daemon config set features.webUi.enabled true
paseo daemon restart   # or `paseo daemon start` if the daemon is stopped
```

For foreground deployments managed by systemd or a container supervisor, pass `PASEO_WEB_UI_ENABLED=true` to `paseo daemon run`:

```bash
PASEO_WEB_UI_ENABLED=true paseo daemon run
```

You can also set it directly in `$PASEO_HOME/config.json`:

```json
{
  "features": {
    "webUi": {
      "enabled": true
    }
  }
}
```

Then open the daemon address in a browser:

```text
http://localhost:6767/
```

## How the connection works

The daemon serves the web UI from the same HTTP origin as its API (`/api/*`), MCP endpoint (`/mcp/*`), and WebSocket upgrade (`/ws`). When you open the page, the app connects back to that origin automatically so you can view your agents immediately without adding a host manually.

To reach a different daemon from the same browser session, add that daemon as another host in the app as usual.

## Topologies

Three common ways to expose the self-hosted UI, ordered by exposure:

- **Same machine**: Daemon and browser run on one host. Open `http://localhost:6767/` with no extra configuration.
- **Private network (LAN or VPN)**: Reach the daemon from other devices on a trusted LAN or [Tailscale](https://tailscale.com) tailnet. Use [Remote access](/docs/server/remote-access#tailscale) for direct plain-HTTP Tailscale setup, or [Tailscale Serve](#tunnels) below to keep the daemon on localhost behind HTTPS (recommended if you download files on iOS).
- **Public reverse proxy or tunnel**: Serve the UI on a domain over HTTPS, terminating TLS at a reverse proxy or tunnel while keeping the daemon bound to localhost.

Verify that a direct local connection works before placing a proxy in front of the daemon so you can separate daemon issues from proxy configuration issues.

## Exposing beyond localhost

By default, the daemon listens on `127.0.0.1:6767`, which is reachable only from the same machine. To accept connections from other devices directly, bind to a network interface:

```bash
paseo daemon config set daemon.listen 0.0.0.0:6767
paseo daemon restart
```

> **Anyone who can reach the listening address can control your agents.** Before binding beyond localhost, set a daemon password and review your host allowlist. Using the [Paseo relay](/docs/server/remote-access#paseo-relay) or keeping the daemon on localhost behind a proxy avoids direct exposure.

Configure two controls before exposing the daemon directly:

1. **Set a daemon password** so only authorized clients can connect:

   ```bash
   paseo daemon set-password
   ```

   See [Access & permissions](/docs/server/access-and-permissions#daemon-password) for password behavior and rate limits. Password authentication controls access but does not encrypt traffic, so terminate TLS in front of the daemon on untrusted networks.

2. **Allow your hostname** so DNS rebinding protection accepts requests for your domain:

   ```bash
   paseo daemon config set daemon.hostnames '[".example.com"]'
   paseo daemon restart
   ```

   See [DNS rebinding protection](/docs/security#dns-rebinding-protection) for how the allowlist works.

> **The static UI loads before authentication by design.** Static assets are served without the daemon password so the login screen can render. The API and WebSocket still require authentication before returning agent data or running commands.

## Reverse proxy

To serve the web UI on a custom domain over HTTPS, terminate TLS at a reverse proxy and forward traffic to the daemon on `127.0.0.1:6767`.

Your reverse proxy must:

- **Forward WebSocket upgrades**: The app streams agent activity over `/ws`. Without upgrade support, the page loads but never connects.
- **Disable response buffering**: Terminal and agent streams are long-lived; buffering makes output appear stalled.
- **Allow long read and send timeouts**: WebSocket connections stay open for the duration of a session.
- **Allow large request bodies**: Prompts and file uploads can exceed small default proxy limits.
- **Preserve `Host` and pass `X-Forwarded-Proto`**: The daemon uses these headers to tell the browser which origin and scheme (`wss://` or `ws://`) to connect back on.

### Nginx

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  listen 443 ssl;
  server_name paseo.example.com;

  ssl_certificate     /etc/letsencrypt/live/paseo.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/paseo.example.com/privkey.pem;

  client_max_body_size 100m;

  location / {
    proxy_pass http://127.0.0.1:6767;
    proxy_http_version 1.1;

    # WebSocket upgrade
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;

    # Preserve origin (including non-default ports) and scheme so the UI connects back over wss://
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

    # Long-lived, unbuffered streams
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
  }
}
```

### Caddy

Caddy handles TLS certificates, WebSocket upgrades, header forwarding, and unbuffered streaming automatically:

```caddy
paseo.example.com {
  reverse_proxy 127.0.0.1:6767
}
```

## HTTPS and TLS

Terminate TLS at your reverse proxy or tunnel and forward plain HTTP to `127.0.0.1:6767`. When the proxy passes `X-Forwarded-Proto: https`, the web app connects back over `wss://` automatically.

The daemon trusts `X-Forwarded-*` headers from loopback proxies by default. If your proxy reaches the daemon from a non-loopback address (for example, another Docker container, a LAN host, or a load balancer), list the trusted proxy ranges in `config.json`:

```json
{
  "daemon": {
    "trustedProxies": ["loopback", "172.16.0.0/12"]
  }
}
```

`PASEO_TRUSTED_PROXIES` accepts the same comma-separated values in foreground deployments:

```bash
PASEO_TRUSTED_PROXIES=loopback,172.16.0.0/12 PASEO_WEB_UI_ENABLED=true paseo daemon run
```

Only set `trustedProxies` to `true` when your final trusted proxy overwrites client-supplied `X-Forwarded-*` headers. Otherwise a client can spoof forwarded header values.

If the UI loads over HTTPS but fails with a browser mixed-content error on `ws://`, either the proxy is not sending `X-Forwarded-Proto: https` or the daemon does not trust the proxy IP address.

## Tunnels

A tunnel provides an HTTPS URL forwarding to your local daemon without managing a reverse proxy or opening inbound ports.

- **Tailscale Serve** keeps the daemon on `127.0.0.1:6767`, restricts access to your tailnet, and manages TLS automatically:

  ```bash
  tailscale serve --bg http://127.0.0.1:6767
  ```

  Allow your MagicDNS hostname (or `.ts.net`) in `daemon.hostnames` (or `PASEO_HOSTNAMES`) so the daemon does not reject requests with `403` — see [DNS rebinding protection](/docs/security#dns-rebinding-protection). Then open `https://<your-machine>.<tailnet>.ts.net/`. Only devices on your tailnet can reach it, and mobile or desktop clients can connect to the same hostname on port `443` with **Use SSL** on.

- **Cloudflare Tunnel** exposes the UI on a public hostname with TLS and WebSocket support:

  ```bash
  cloudflared tunnel --url http://localhost:6767
  ```

  Cloudflare terminates TLS and forwards `X-Forwarded-Proto: https`. Because the tunnel URL is public, set a daemon password before starting it.

## Security

When you self-host the web UI, you control network exposure and authentication:

- **Set a daemon password before exposing the daemon beyond localhost.** See [Access & permissions](/docs/server/access-and-permissions#daemon-password).
- **Use HTTPS on every untrusted network.** Password authentication restricts access but does not encrypt traffic.
- **Keep the daemon bound to `127.0.0.1:6767`** whenever possible, and expose only your reverse proxy or tunnel.
- **Configure `daemon.hostnames`** for every custom domain pointing at the daemon.

See [Security overview](/docs/security) and [Relay encryption](/docs/security/relay-encryption) for the full threat model.

## Troubleshooting

- **Blank page or 404 at `/`**: The web UI is not enabled. Set `features.webUi.enabled` to `true` (or run with `PASEO_WEB_UI_ENABLED=true`), restart the daemon, and confirm with `paseo daemon status`.
- **Page loads but never connects**: The proxy is not forwarding WebSocket upgrades or is stripping the `Host` header. Verify `Upgrade` and `Connection` headers in your proxy configuration.
- **Connects, then output freezes**: Response buffering is enabled or read timeouts are too short. Disable proxy buffering and increase timeouts.
- **"Mixed content" or blocked WebSocket over HTTPS**: The app fell back to `ws://`. Forward `X-Forwarded-Proto: https` and configure `daemon.trustedProxies` if the proxy is not on loopback.
- **`403 Host not allowed`**: Add your domain to `daemon.hostnames` or `PASEO_HOSTNAMES`. See [DNS rebinding protection](/docs/security#dns-rebinding-protection).
- **Large prompts or uploads fail**: Raise the proxy request body limit (`client_max_body_size` in Nginx).

## See also

- [Docker](/docs/server/docker): Official container image with the bundled web UI enabled by default.
- [Access & permissions](/docs/server/access-and-permissions): Daemon passwords, access control, and device invitations.
- [Configuration](/docs/configuration): `config.json` settings and environment variables.
- [CLI reference](/docs/reference/cli): Complete `paseo daemon` commands.
- [Community projects](/docs/community): Community-built self-hosting tools.
