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

## Provider: one Kimi Code entry

The same plugin also registers a **Kimi Code** provider (`id: kimi`, label `Kimi Code`, launched
as `kimi acp`), so both CLI homes appear as model rows inside one selector entry instead of one
provider per home:

| Account key | Label  | Home                 |
| ----------- | ------ | -------------------- |
| `a`         | Kimi A | `$HOME/.kimi-code`   |
| `b`         | Kimi B | `$HOME/.kimi-code-b` |

- Each base model — `kimi-code/k3`, `kimi-code/k3.1-pro`, `kimi-code/k3.1-pro-highspeed` — is
  listed once per account as `<baseModelId>@<accountKey>`. Thinking options, default thinking
  option, context window and aliases come from the CLI catalog.
- Other models the CLI advertises are dropped, so the selector never offers a row with no account
  home behind it.
- On `session.open` the `@<accountKey>` suffix is stripped before the CLI sees the model id, and
  `KIMI_CODE_HOME` is set to that account's home. Every other variable in the session env is
  preserved.
- The catalog cache key is namespaced (`kimi-code-multi:v1`), so the daemon does not reuse the
  native `kimi` catalog.

The usage cards and the provider share the same homes, but not the same lookup: the cards come
from discovery, while the provider's home table is fixed. Remove any `agents.providers.kimi` or
`agents.providers.kimi-b` override from `config.json`; a config provider with the same id shadows
this one.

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
- The default home has no label. Sibling homes use a readable label (`~/.kimi-code-b` becomes
  `Kimi B`); other custom homes use their directory name. A numeric suffix is added when two
  labels collide.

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
one row per login, with `Kimi B` visible as its own card.

## Keeping tokens fresh

Kimi Code access tokens live for 15 minutes, and Paseo never refreshes or writes a login store:
it reports the card as `expired` until the CLI renews the token. The CLI refreshes its own store
on any real run, and `kimi login` renews the stored token silently while the session is still
valid — no browser, no prompt.

A timer is the unattended fix. The script below covers **every** Kimi home it finds
(`~/.kimi-code`, `~/.kimi-code-b`, `~/.kimi-code-*`, ...), reads the newest `expires_at` in each
home, and calls the CLI only when five minutes or less remain, so new homes are picked up without
editing the script. Save it as `$HOME/.local/bin/refresh-kimi-logins.sh` and `chmod +x` it:

```bash
#!/bin/bash
set -u
KIMI="$HOME/.kimi-code/bin/kimi"
LOG="$HOME/Library/Logs/kimi-refresh.log"
LIMIT=30
[ -x "$KIMI" ] || exit 0
mkdir -p "$(dirname "$LOG")"
log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG"; }
run_limited() {
  if command -v timeout >/dev/null 2>&1; then timeout "$LIMIT" "$@"; else
    /usr/bin/perl -e 'alarm $ARGV[0]; exec @ARGV[1..$#ARGV]' "$LIMIT" "$@"
  fi
}
for home in "$HOME"/.kimi-code "$HOME"/.kimi-code-*; do
  [ -d "$home" ] || continue
  compgen -G "$home/credentials/*.json" >/dev/null || continue
  left=$(python3 - "$home" <<'PY'
import glob, json, os, sys, time
best = 0
for f in glob.glob(os.path.join(sys.argv[1], "credentials", "*.json")):
    try:
        best = max(best, int(json.load(open(f)).get("expires_at") or 0))
    except Exception:
        continue
print(best - int(time.time()))
PY
)
  if [ "${left:--1}" -gt 300 ] 2>/dev/null; then log "[${home##*/}] ${left}s left, skipped"; continue; fi
  out=$(KIMI_CODE_HOME="$home" run_limited "$KIMI" login 2>&1); code=$?
  log "[${home##*/}] exit=$code ${out//$'\n'/ | }"
done
```

Install a LaunchAgent that runs it every ten minutes (`launchd` needs absolute paths, so the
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
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/com.paseo.kimi-refresh" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.paseo.kimi-refresh.plist"
launchctl kickstart -k "gui/$(id -u)/com.paseo.kimi-refresh"
```

The log shows one line per home per run (`skipped`, `exit=0 Logged in ...`, or the device code if
re-authentication is needed). The timer runs while the Mac is awake; after sleep, `launchd`
catches up on wake.

## Limitations and troubleshooting

- **Card shows `expired`.** The refresh timer has not run yet, is not installed, or the Mac was
  asleep. Check `$HOME/Library/Logs/kimi-refresh.log`; if the login itself is dead, run `kimi login`
  once in that home. Paseo never writes the store itself, so the timer is what clears the card.
- **Do not log the same account into two homes.** Both homes then share one refresh token, and
  every refresh rotates it — the other home gets logged out on its next use. Use one home per
  account.
- **`KIMI_CODE_HOMES` exported globally.** An `export` in your shell profile reaches the daemon
  started from that shell and disables the default scan, sibling detection, and the legacy
  `$HOME/.kimi` home. Prefer `KIMI_CODE_HOME` for a single login, and set `KIMI_CODE_HOMES` only
  for the process that needs it. Entries are used verbatim (absolute paths, no `~` expansion) and
  empty entries are ignored.
- **Removing a login.** Delete its home and reload; the card disappears on the next discovery.
