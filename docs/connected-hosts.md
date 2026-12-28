# Connected hosts

A saved host belongs to the daemon that stores it. The app's saved connections remain a separate list.
Connect A to B through `paseo --host A host` or `paseo.hosts`. Consumers select B by its learned `serverId`; management uses the stable
`registrationId` created before B is reachable.

## Ownership and authority

Credentials live in A's `hosts.json`, written atomically with mode `0600` on POSIX systems. Discovery returns a safe
target description. Replacement inputs never come back through a read API. Keep this file private
when collecting diagnostics or backing up daemon state.

The authenticated producer owns its source key. Repeating an unchanged add returns the saved entry,
including a user's disabled state. Changed input requires an explicit update. Display labels and
access can be changed by users with `tunnel.manage`; connection and metadata changes require the
producer or `access.manage`. Removing a producer-managed entry allows that producer to add it again.
Disabling retains the opt-out.

Each enabled registration owns one physical daemon link, shared by status monitoring and every
routed API scope. Each scope owns an isolated virtual session on B. A derives its identity from the
admitted origin session, producer, and logical SDK scope. B admits virtual sessions under the actual
physical link principal, then intersects forwarded caller grants with that link's current authority.
Changing or resuming a parent's grants closes its existing channels; reconnect re-admits demand with
current authority. A routed API cannot select a second hop, and saving a host grants no reverse access.

A producer that registers a host through a routed API is qualified on B as
`route:<B principal>:<A serverId>:<A producer>`, with each component percent-encoded. This namespace belongs to the authenticated link
principal. An ordinary direct B consumer does not become that producer by supplying a source key.
The optional `server_info.sourceId` reports this producer identity separately from the authenticated admission principal.
Trusted server plugins retain the authority of their runtime; they are not sandboxed by this feature.

## Delegating agents

Agent MCP discovers destination IDs with `list_hosts`. `create_workspace`, `list_workspaces`,
`create_agent`, `send_agent_prompt`, `subscribe_agent`, `unsubscribe_agent`, `get_agent_status`,
`get_agent_activity`, and `list_agents` accept `serverId`; omission selects the calling daemon.
Remote creation requires a destination workspace and explicit provider/model. Caller filesystem
defaults apply only on the calling daemon. Prompting a remote agent leaves existing subscriptions
untouched and reports `subscribed: true | false`. Remote agent lists have no caller-directory
default; pass `cwd` to filter them.

The parent’s Subagents track shows qualified children across connected hosts. Opening a child uses
the ordinary conversation on the destination's session. The runtime selects among that host's
connection candidates, including direct connections and routes discovered through another daemon.
Adding a direct connection to a discovered host adds another candidate. If no candidate connects,
the destination workspace keeps its existing disconnected or reconnecting behavior.

Subscription notifications name the destination server and target agent. The caller's daemon owns
durable `agent_subscriptions` rows in SQLite and restores observation across reconnects and daemon
restarts. Restarting the caller's daemon does not imply that a remote target stopped. Transient
remote observation failures or offline blips retry with capped backoff instead of dropping the
subscription. A confirmed removed host registration ends subscriptions to that host and notifies
subscribers of host unavailability. Archiving or deleting the remote target ends the subscription
according to the [agent subscription archive rules](agent-lifecycle.md#relationships).

Remote creation and local subscription persistence are separate commits. A failed local write reports
failure even if the destination already created the agent; inspect it before retrying creation.
See [agent subscription lifetime](agent-lifecycle.md#relationships) for durability, settlement,
and loop-suppression semantics.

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

## Connections and recovery

The shared Node connector owns the target grammar and each connection attempt, including a fresh
SSH process. SSH reaches an already running daemon. The shared client connection lifecycle owns
physical reconnect and keepalive; the registry retains configuration, identity acceptance, and recovery
status. Unreachable registrations remain saved. Identity is pinned when discovered. Self and duplicate
registrations remain inspectable; a changed destination requires explicit identity replacement.

Both daemons advertise `connectedHosts`; the shared link additionally requires `hostMultiplexing`.
A completes capability and pinned-identity checks on each physical recovery before admitting channels. There is no local fallback. An older daemon continues to serve existing local
operations; requesting this feature gives update guidance. The registry retries an older destination
with capped backoff, so it comes online once updated. SSH-level failures (a locked agent, a missed
approval prompt, a host key added later) stay `offline` and retry with the same backoff. Self,
duplicate, changed-identity, and authentication failures rejected by the destination daemon stay in
`error` until an update changes the connection, `enabled`, or
`replaceIdentity`, or A restarts.

Disposing a routed API releases its observations and session. It does not remove the saved host or
affect sibling API scopes. Disposing the origin cascades to its derived scopes. Observations restore
through the usual owned-subscription contract. The ordinary client queues new requests while connecting
within its existing deadline and rejects requests while disconnected. Connection loss clears old
waiters and queued sends. Submitted requests with no response fail with `DaemonConnectionError`
(`DAEMON_CONNECTION_LOST`), optional `outcome: "unknown"` and known `serverId`. Inspect the destination
before retrying a mutation.
Ordinary non-recoverable mutations are not automatically replayed. Existing acknowledged/idempotent
creation recovery retains its request identity and resumes through the ordinary creation lifecycle. Multiplexing changes only the transport: ordinary permission
RPC codes pass through unchanged, and connection/recovery behavior matches direct clients.

Text session envelopes carry a channel identifier. Binary routing adds an opcode, a bounded UTF-8
channel identifier, and the original terminal or file-transfer bytes. It never converts those bytes to
base64 JSON. The existing direct binary opcodes and 100 MiB message limit remain unchanged; routed
payloads reserve space for the routing header inside that limit. Relay encryption retains its own
existing frame limit.

Host links cap saved registrations, simultaneous channels, handshake lifetime, frames, physical
output, and aggregate queued bytes. Capacity checks use the actual escaped outer JSON or binary
frame size. Awaitable output completes when the physical send completes. An overflowing channel
closes without closing siblings or the saved link. Routed sessions release resources on disconnect;
subscription demand is rebuilt by its owning client on reconnect.

See the [SDK reference](../public-docs/sdk/reference.md#clienthosts),
[CLI reference](../public-docs/cli.md#connected-hosts), and
[plugin reference](../public-docs/plugins/reference.md#connected-hosts).
