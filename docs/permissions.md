# Daemon permissions

Semantic permissions are the only authority. RPC names and protocol namespaces grant nothing. The user guide is [access and permissions](../public-docs/server/access-and-permissions.md).

## Rules

- Permissions only allow. Missing authority denies. Do not add deny rules.
- Never branch authorization on `service` or a role name.
- Owner and Collaborator are presets that expand into permissions once. Never persist them as roles.
- Adding a permission never widens an existing account, token or approval.
- A principal is not its credential. You can rotate a credential or attach a second device without changing the principal.
- A principal grants only what it holds. A session can narrow those grants, never widen them.
- Agents and terminals share workspace authority. Both run code, so the daemon cannot isolate one from the other.
- Hub users and roles are opaque to the daemon.
- Workspace-scoped grants cannot ship until every read and observation enforces the boundary. Start with [file preview](../SECURITY.md#local-daemon-trust-boundary).

## Host instructions

Only an unscoped session with `access.manage` can manage host instructions. Creating a
conversation grant or approving a prompt also requires prompt authority. Setting or recovering
a host policy requires both prompt and conversation discovery authority. Removing a host
policy while retaining conversation grants requires prompt authority because the surviving
grants can restore unattended delivery.

## Admission order

A device on the local socket is the Owner. Every other connection, `127.0.0.1` included, is judged once, on everything it brought. The first of these that applies decides:

1. An invite, unless the device also brings a sign-in plugin credential. A password sent with it is not looked at.
2. A sign-in plugin, when it is asked.
3. A saved sign-in that has not been removed: its own account and permissions, whatever password came with it.
4. The host password: the Owner.
5. Neither: refused if the host has a password or requires sign-in on this route, otherwise the Owner.

A wrong host password counts as none. Judge the password before you store anything, so a refusal spends no invite and saves no sign-in.

A redeemed invite and a cancelled one both report `invite_used`.

## Saved sign-ins

- The app keeps one keypair per host, so hosts cannot correlate a device.
- A refused connection never deletes a keypair. The relay can refuse one that a direct connection is using.
- Never fall back to the old shared `@paseo:device-keypair-v1`. It would sign a removed and re-added host back in.
