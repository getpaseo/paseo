# Connected hosts

A saved host belongs to the daemon that stores it. The app's saved connections are a separate list. The user guide is [connected hosts](../public-docs/server/connected-hosts.md).

## Ownership and authority

- Credentials never come back through a read API. Keep `hosts.json` private in diagnostics and backups.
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

## Allow instructions from another host

On the receiving host, open **Settings → [host] → Devices → Allow instructions from another host**.
Choose a connected sending host and set its default. **Ask each time** holds prompts for approval
on this page. **Allow unattended** queues them on arrival. A workspace can inherit the default,
require approval, allow unattended instructions, or block instructions from that sender entirely.
The policy covers existing conversations in the receiving workspace. Both daemons need a build
with workspace instruction policies, and the receiving host must have relay enabled.

Ask an agent on the sending host to use `list_instruction_targets` and `send_host_instruction`.
If discovery returns `nextPages`, pass an entry back to `list_instruction_targets` to continue
that host's list.
Use the receipt with `get_host_instruction_status` or `cancel_host_instruction`. The sending daemon
retries delivery when the receiver wakes. The receiving daemon waits for a busy conversation to finish
its current turn. **Stop** holds already queued instructions until a new prompt starts a turn.
During the instruction, the receiving agent can use `reply_host_instruction` once. The sending
daemon picks up the text with the receipt and queues it in the originating conversation. A busy
agent gets the reply after its turn. This works with a one-way grant. Requests sent outside an
agent session have no conversation to wake, so read their replies with `get_host_instruction_status`.

The destination owns the grant and can revoke it while the source is offline. The instruction relay
uses its own endpoint identity for instruction traffic and separately authorized activity reads. The host policy
applies to anyone who can direct agents on the sending daemon. Review any ordinary connected-host
registrations separately if the machines also use general host routing.

## Share read-only activity summaries

On the receiving host, open **Settings → [host] → Devices → Share activity summaries**.
Select the reader host and a workspace, then choose **Share activity summary**. Both daemons need
activity-summary support and the receiving host needs relay enabled. The reader must be online to
install the grant. Each grant covers one active workspace. You can revoke it from this panel while
the reader is offline. Instruction settings and activity grants are independent. Authorized
workspace readers on the reader daemon can use its activity grant.

From the reader, call `list_host_activity_summaries` to discover registered receiver/workspace
pairs, then pass `serverId` and `workspaceId` to read one workspace. Each page contains up to 100
changed conversations in timestamp and agent ID order. Continue with `nextCursor` as `cursor`
and the same receiver and workspace. After the final page, pass its `checkpoint` as `since`
on the next poll. Replace local rows by agent ID. The result reports current state within each poll
window. It does not include intermediate transitions or deletion records. Restart a scan from
your last complete checkpoint if a renewed grant invalidates a cursor.

An available page may be empty. `denied` means there is no usable grant for that target.
`unknown` indicates unavailable coverage, such as a disconnected receiver. Keep your last
checkpoint and retry. Offline reads never serve cached summaries. The reader's discovery list
reports locally installed registrations and does not assert availability.

The receiver shares agent IDs, lifecycle status, update and attention times in Unix milliseconds,
and the latest recorded turn outcome. Outcome is `unknown` until an explicit terminal event is
recorded. Hidden and archived conversations are excluded. Reads neither start sessions nor include
conversation text, titles, paths, errors, or tool output.
