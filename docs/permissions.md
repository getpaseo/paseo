# Daemon permissions

The daemon authorizes principals with semantic permissions. RPC names and protocol namespaces are not authority.

## Model

```text
principal -> grants
    |
    +-- authenticated by a device or service credential
    `-- opens a session with equal or narrower authority
```

A principal is the durable identity the daemon authorizes. A credential proves that a device or service represents it. Keep them separate so you can rotate credentials, attach more than one device, and revoke a Hub user without inventing daemon user accounts.

Accounts are the principals that humans and software sign in as, and they all have one shape. `permissions` is the only thing that says what an account may do. `service` marks an account held by software, so non-service account surfaces, such as **Accounts** and prompt attribution, leave it out. Do not branch authorization on it. `metadata` is data for plugins: Paseo stores it and never reads a key, and writing it takes `access.manage` even on your own account. The built-in root is the account whose id is `owner`.

An invite is neither. It is an expiring, single-use exchange that creates a principal and saved sign-in with the permissions selected by its issuer. A spent invite is refused as `invite_used` whether it was redeemed or cancelled: the store records one consumed time for both.

## Admission order

A device on the local socket is the Owner. Every other connection, one to `127.0.0.1` included, is judged once, on everything it brought. A device that names a public key in its `hello` signs a challenge first, and the host decides when it has the signature. A password sent as the WebSocket opens refuses nothing by itself, so direct and relay give the same answer. The first of these that applies decides:

1. An invite, unless the device also brings a sign-in plugin credential. A password sent with it is not looked at.
2. A sign-in plugin, when it is asked.
3. A saved sign-in that has not been removed: its own account and permissions, whatever password came with it.
4. The host password: the Owner.
5. Neither: refused if the host has a password or requires sign-in on this route, otherwise the Owner.

A wrong host password counts as none. A sign-in plugin is asked about a device that the host password has not let in, if the device brings the plugin's credential or no invite. With a plugin installed, a saved sign-in's password is therefore checked, and a wrong one counts against the attempt limit. Without one it is never checked.

The password that counts is the one the host has when it decides. One that is changed or removed while the device is signing in no longer skips the plugin.

When the attempt queue is full and a sign-in plugin is installed, a device that sent a password is refused with "Too many password attempts" before the plugin is asked. The password might have been right, and then the plugin has no say.

A device that brings both a plugin credential and an invite gets the plugin's answer without a challenge. The plugin's answer is final there, so the invite's new key is never stored, and a device that signs a challenge and gets in replaces its saved key with the one it sent.

A password is judged before anything is stored, so a password refusal spends no invite and saves no sign-in. HTTP has no `hello`: a wrong password is refused at once and saved sign-ins do not apply.

## Saved sign-ins in the app

The app keeps one keypair per host, so hosts cannot correlate a device by its key and removing a host ends that host's sign-in. These rules keep that true:

- The app saves the host password and sends it on every connection, direct and relay. Setting or changing it from a device replaces that device's saved copy, and removing it clears the copy. The password is a second way in, so a signed-out device that holds the current one signs back in as Owner until the password changes. A redeemed invite leaves the saved password in place, and the app never sends a saved password with an invite. Devices advertise `keeps_host_password`, and the host stores nothing for their password. A device without it has dropped the password, so the host saves an Owner sign-in for the key it proves.
- Every invite saves a new keypair, written only once the host admits it. Reusing the saved key would fail with `device_key_conflict` when the invite names a different account from the one the key is signed in to. A typed host password sends the saved key directly and stores nothing for it.
- A sign-in attempt can be cancelled until the host admits it. After that the key is saved and the invite is spent, so the host is kept. A cancel that lands between the host redeeming an invite and the app reading its answer saves nothing and leaves the invite spent.
- Removing a host deletes its key. Removing it while connected signs out the device first; offline, the host keeps listing the device.
- Signing in with a new invite on a saved host signs out the old saved sign-in, since its key is gone.
- A refused connection never deletes a key. The relay can refuse a key that a direct connection to the same host is using.
- Storage is the source of truth. Memory holds only keys not yet written, so a key removed in another browser tab is not used again. Each new key is written once, so signing in cannot bring a removed key back.
- A host without a key gets a new one. Never fall back to `@paseo:device-keypair-v1`, the single key older builds shared: it is copied once onto the hosts saved at upgrade, and a fallback would sign a removed and re-added host back in. If a copy fails, the next launch retries only the hosts still listed from the first attempt, and removing a host takes it off that list.

A host password change or removal closes the sessions that stand on the password alone and keeps every session with a saved sign-in. A remote session removes the password only if it can sign in afterwards. Where any route will ask for an invite, one the password alone admitted is signed in first, for the key it proved, and the response names that saved sign-in in `enrolledCredentialId`. Without a proven key, or with a key whose saved sign-in belongs to another account, it is refused. The local socket and the config file are not restricted, so the host machine can always remove it. A removal leaves access control as it is, so where an invite is asked for, a removal from the host machine still locks out a device that has no key. The refusal therefore tells the person to update the app and reconnect first, and does not send them to the host.

## Saved sign-ins in the CLI and SDK

Given a `paseoHome`, the Node file store keeps one key per host under `client-keypair.json.hosts/`, and the CLI generates a new one for every invite. Given a `filePath`, the store holds the one key in that file. The CLI differs from the app:

- A host without its own key is offered `client-keypair.json`, the single key older builds shared, and the admitted key is saved for that host. This includes hosts added after the upgrade.
- `client-keypair.json` is never written or deleted, so an older build can still sign in with it. Keys saved since are invisible to it.
- Keep key files under the `client-keypair.json` name. Daemons refuse to serve that prefix to their devices, which matters when the CLI and a daemon share a `$PASEO_HOME`.

The SDK sends `keeps_host_password` by default, so a password sign-in saves nothing for its key. A caller that passes `password` once and the key alone afterwards declares `capabilities: { keeps_host_password: false }`.

## Permissions

| Permission          | Authority                                                                  |
| ------------------- | -------------------------------------------------------------------------- |
| `daemon.read`       | Daemon status, diagnostics, configuration, provider and plugin information |
| `daemon.manage`     | Restart, update, configuration changes, providers, skills, plugin changes  |
| `tunnel.manage`     | Relay, Hub, service tunnel, and public endpoint relationships              |
| `access.manage`     | Invites, accounts, saved sign-ins, grants, and revocation                  |
| `workspace.read`    | Projects, workspaces, agents, timelines, files, diffs, and terminal output |
| `workspace.write`   | Prompts, agent control, files, terminals, git operations, and scripts      |
| `workspace.manage`  | Create, rename, archive, and remove projects and workspaces                |
| `automation.manage` | Schedules, heartbeats, and loops                                           |
| `hub.execute`       | Agent lifecycle, workspace titling, observation, and recovery              |

Agents and terminals use workspace authority. Both can execute code and mutate the workspace, so separate write permissions would claim an isolation boundary the daemon cannot enforce.

Connected-host management uses `tunnel.manage`; source-owned connection and metadata replacement
requires the producer or `access.manage`. Routed operations retain both caller and link authority,
see [Connected hosts](connected-hosts.md#ownership-and-authority).

Owner and Collaborator are role presets expanded into explicit permissions. Do not persist them as roles. Adding a permission must not silently widen an existing principal. [MCP Server](mcp-server.md) tokens, sign-in approvals, and approval codes follow the same rule with their own presets.

Permissions are additive allows. Missing authority denies the operation. Do not add deny precedence.

## Resources

Permissions are daemon-wide today. Future grants may select workspaces or agents, but operation classification remains inside the authorization module:

```ts
type Grant = {
  permission: Permission;
  resource: { kind: "daemon" } | { kind: "workspace"; ids: string[] };
};
```

A delegating principal can grant only authority it already possesses. A session may attenuate its principal's grants but cannot widen them.

Workspace-scoped grants require every resource-bearing operation and outbound observation to enforce the same workspace boundary. File preview currently accepts any daemon-readable regular file outside daemon state (see [SECURITY.md](../SECURITY.md#local-daemon-trust-boundary)), so it must gain resource enforcement before workspace-specific access ships.

## Hub

The Hub authenticates as a service principal. Its locally selected grants decide whether it may execute agents, manage the daemon, manage tunnels, or manage access.

Hub user and role identifiers remain opaque external subjects. The Hub may create and revoke linked daemon principals when granted `access.manage`; the daemon does not interpret accounts, organizations, or roles.

Hub enrollment and permission updates exchange these semantic permissions directly. Legacy persisted Hub relationships that contain `hub.execution.*` migrate once to `hub.execute` when the daemon loads them; new relationships never persist or emit transport scopes as authority.
