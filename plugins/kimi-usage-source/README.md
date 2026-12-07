# Kimi Usage Source

Bundled Paseo plugin that reports quota for [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) logins.
It reads the CLI's own credential stores and never writes to them.

## What it reports

The host-wide Usage modal shows one card per login:

- **Five-hour window** — the rolling limit from the CLI's `/usages` response.
- **Monthly total** — the `limit_month_total` entry, with its reset time.
- **Per-account cards** — every Kimi home found on the machine gets its own card, plus one
  `default` card when `KIMI_TOKEN` or `KIMI_API_KEY` is set.

An unreachable, expired, or rejected login stays visible with its own problem label instead of
hiding the other cards. Paseo does not refresh tokens: an expired access token is reported as
`expired`, and a 401/403 as `rejected`.

## Multiple accounts

`discover` resolves Kimi homes in this order:

1. `KIMI_CODE_HOMES` — `path.delimiter`-separated list. When set to a non-empty value it is the
   **only** source of homes; the default scan is skipped.
2. Otherwise `KIMI_CODE_HOME` (or `$HOME/.kimi-code`), then sibling directories matching
   `$HOME/.kimi-code-*` that actually hold credentials, then the legacy `$HOME/.kimi`.

Inside each home the plugin prefers the deployment slot with the newest `expires_at`, so an old
slot left behind by a previous login never shadows the current one. Homes without an access token
are skipped.

Accounts are identified by home, not by token:

- `key` is `sha256(home path)` truncated to 16 characters, so token rotation keeps the same card.
  `default` stays reserved for `KIMI_TOKEN`/`KIMI_API_KEY`.
- Two homes holding the same access token are merged into one card, so a copied home does not
  produce a duplicate.
- The default home has no label. Other homes are labelled with the directory name
  (`kimi-code-b`), and a numeric suffix is added when two labels collide.

## Setup: add a second Kimi login

### 1. Create the home and log in

```bash
KIMI_CODE_HOME=$HOME/.kimi-code-b kimi login
```

Keep it on one line: `KIMI_CODE_HOME` only applies to that command, so the login lands in
`$HOME/.kimi-code-b/credentials/` and your existing login is untouched.

### 2. Give Paseo a provider for that login

Add an alias to `$HOME/.paseo/config.json` (or `$PASEO_HOME/config.json`):

```json
{
  "agents": {
    "providers": {
      "kimi-b": {
        "extends": "acp",
        "label": "Kimi Code (B)",
        "command": ["kimi", "acp"],
        "env": {
          "KIMI_CODE_HOME": "$HOME/.kimi-code-b"
        },
        "shownModels": ["kimi-code/k3", "kimi-code/k3.1-pro", "kimi-code/kimi-for-coding"]
      }
    }
  }
}
```

`env` values are passed to the CLI verbatim, so replace `$HOME` with the output of `echo $HOME`
before saving. `shownModels` is optional; drop it to show every model the CLI advertises.

### 3. Reload and verify

```bash
paseo reload
paseo usage --refresh
paseo usage ls
```

The first command reloads `config.json` without restarting the daemon. The last two should list
one row per login, with `kimi-code-b` visible as its own card.

## Keeping tokens fresh

Kimi Code access tokens are short-lived (15 minutes) and Paseo only reads them. The CLI refreshes
its own store while it runs, so logins stay fresh while you use the agent. A machine with no
recent CLI activity eventually shows an `expired` card; opening the CLI once clears it.

For unattended machines, run `kimi login` on a timer — an existing refresh token is renewed
without prompting, and if interactive authentication is ever needed the device code lands in the
log. Save this as `$HOME/.local/bin/refresh-kimi-logins.sh` and make it executable:

```bash
#!/bin/sh
set -eu
KIMI="$HOME/.kimi-code/bin/kimi"
LOG="$HOME/Library/Logs/kimi-refresh.log"
mkdir -p "$(dirname "$LOG")"
for home in "$HOME/.kimi-code" "$HOME/.kimi-code-b"; do
  echo "$(date -u +%FT%TZ) refreshing $home" >>"$LOG"
  KIMI_CODE_HOME="$home" "$KIMI" login >>"$LOG" 2>&1 || echo "login failed for $home" >>"$LOG"
done
```

Install a LaunchAgent that runs it every 10 minutes (`launchd` needs absolute paths, so the
heredoc expands `$HOME` while writing the plist):

```bash
mkdir -p "$HOME/Library/LaunchAgents"
cat >"$HOME/Library/LaunchAgents/com.paseo.kimi-refresh.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.paseo.kimi-refresh</string>
  <key>ProgramArguments</key><array><string>$HOME/.local/bin/refresh-kimi-logins.sh</string></array>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/kimi-refresh.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/kimi-refresh.log</string>
</dict>
</plist>
EOF
launchctl unload "$HOME/Library/LaunchAgents/com.paseo.kimi-refresh.plist" 2>/dev/null || true
launchctl load "$HOME/Library/LaunchAgents/com.paseo.kimi-refresh.plist"
tail -f "$HOME/Library/Logs/kimi-refresh.log"
```

## Limitations and troubleshooting

- **Card shows `expired`.** The access token went stale. Run `kimi` once in that home, or wait for
  the refresh job; Paseo will not touch the store itself.
- **Do not log the same account into two homes.** Both homes then share one refresh token, and
  every refresh rotates it — the other home gets logged out on its next use. Use one home per
  account.
- **`KIMI_CODE_HOMES` exported globally.** An `export` in your shell profile reaches the daemon
  started from that shell and disables the default scan, sibling detection, and the legacy
  `$HOME/.kimi` home. Prefer `KIMI_CODE_HOME` for a single login, and set `KIMI_CODE_HOMES` only
  for the process that needs it. Entries are used verbatim (absolute paths, no `~` expansion) and
  empty entries are ignored.
- **Removing a login.** Delete its home and reload; the card disappears on the next discovery.
