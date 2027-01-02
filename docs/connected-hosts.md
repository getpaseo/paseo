# Connected hosts

A saved host belongs to the daemon that stores it. The app's saved connections are a separate list. The user guide is [connected hosts](../public-docs/server/connected-hosts.md).

## Ownership and authority

- Credentials never come back through a read API. Keep `paseo.db`, and the `hosts.json` it was imported from, private in diagnostics and backups.
- A routed call gets the caller's grants intersected with the link's current authority.
- A routed API cannot take a second hop. Saving a host grants it no access back.
- A producer that registers through a routed API is namespaced as `route:<link principal>:<origin serverId>:<producer>`. A direct client cannot claim its source key.
- Trusted server plugins keep their runtime's authority. This feature does not sandbox them.

## Delegating agents

- A remote operation never falls back to the local daemon.
- The caller's filesystem defaults apply only on the calling daemon.
- Remote creation and the local subscription commit separately. A failure can leave the agent created, so inspect before you retry.

## Recovery

- A mutation with no response has an unknown outcome. Never replay it automatically. Only idempotent creation resumes, under its original identity.
- A host's identity is pinned at discovery. A changed destination needs explicit replacement.
- Multiplexing changes only the transport. Permission errors and recovery match a direct client.
