# Timeline sync

Agent chat delivery has two paths:

1. **Live stream** — `agent_stream` WebSocket messages for immediacy. These may be delta-shaped lifecycle updates.
2. **Authoritative history** — `fetch_agent_timeline_request` for correctness. This always returns full projected timeline items, never lifecycle deltas.

Pagination bounds each read, not total resident history. Streaming overhead must remain
proportional to the retained transcript. Cumulative text snapshots must be released after their
deltas have been consumed.

The invariants are:

> A continuously subscribed client applies every committed row in order. Opening or resuming an
> agent establishes the daemon's current tail in one complete-turn request, with older history reachable
> through backward pagination.

Every item is bounded before it enters either delivery path, because a timeline page is one
WebSocket message and the daemon closes a socket whose outbound buffer passes 64 MiB. Tool calls get
64 KiB and other items 256 KiB. Over budget, the largest strings are cut to a shared length with a
`…[truncated 12.3 MB]` marker, and an oversized `data:` URL is replaced by the marker. Strings up
to 1 KiB stay whole, so ids and paths survive. Arrays drop their trailing elements without a marker
element, so typed arrays still match the wire schema. Limiting an item twice gives the same item. The
budget does not bound wide objects or multi-byte text. The same
bounded item is used for runtime timeline rows and live stream events. Provider history hydration
applies the same rule so reopening an agent cannot restore an oversized payload. Fetches apply it
again to assistant and reasoning rows the projection merges from many chunks.

## Owned history

The daemon owns each agent's history in `AgentTimeline`
(`packages/server/src/server/agent/timeline/`): one ordered history per agent, with each provider
child's descriptor and history in a child scope of the same agent. Each source event advances the
stream sequence, then replaces the previous tool state or merges into the current text item.
Intermediate payloads are never retained for history or catch-up.

History is append-only: rewind, import, reload and archive never delete or rewrite a row. Only
deleting the agent, or a provider removing one of its own children, deletes history.

- **Rewind** retires a range of rows. They leave the conversation and stay stored, in the same
  epoch. See [Rewind retires rows](#rewind-retires-rows).
- **Provider history** is imported only into an agent that has no history. After that, resume
  does not read it. Reload agent and Unarchive require the provider history to start with the
  same prompt IDs and text in order. They then append whole new turns, starting at the next
  prompt. Existing replies, including partial replies, stay as recorded. If the prompts differ,
  for example because the provider stored expanded attachment text, the chat stays unchanged and
  Paseo reports a mismatch. A provider child Paseo already holds, listed or retired, is never imported again.
- **Archive and reload** keep the history and the provider children. An archived chat reads them
  without its provider. Opening a stored agent that has no provider session to resume starts its
  first session on the same history.
- **Delete** removes the agent's history and every child's, retired ones included, before the
  agent record. If the history cannot be removed, the request fails and the agent stays listed. The
  user can keep using it and delete it again.

`epoch` is the stored history's identity, minted once when the history is created.

`AgentTimeline` serializes every operation of one agent, child scopes included, and keeps its
state in an `AgentTimelineBackend`: the sequence, the rows and retirements, prompt identities, the
open rewind, and the children. The backend contract suite is `agent-timeline.test.ts`, run over
`TIMELINE_CONTRACT_BACKENDS` in `timeline/testing.ts`. The daemon uses the SQLite backend in the
[daemon database](data-model.md#daemon-database). History, retirements, the open rewind, and
provider children survive a daemon restart in the same epoch, so clients keep their cursors. A
closed or archived agent holds no history in memory. Each fetch reads the page from the database
and starts no provider. An internal agent, such as the one that writes a commit message, keeps its
history in a memory backend instead, so it leaves nothing on disk. The memory backend also serves
tests.

An open rewind is stored with the history. Resuming an agent whose history holds one settles it
before the agent takes prompts: a recorded provider cut is committed, and an unknown outcome is
judged from the resumed provider history. When that history proves nothing, the rewind stays open
and the agent refuses prompts with the unknown-outcome error.

## Presence is not delivery

Client heartbeat reports presence:

- device type
- app visibility
- focused agent
- last activity time

Heartbeat is used for notification routing. It must not be used as a correctness gate for `agent_stream` delivery. A stale mobile focus heartbeat may affect whether the user gets notified; it must not make timeline rows disappear from the live stream.

## Gap recovery is paged but complete

Large unbounded timeline responses can exceed relay frame limits, so catch-up uses bounded pages. Bounded does not mean partial.

Page limits are projected-item targets. A tool call lifecycle is one projected item even if it spans many source sequence numbers, and assistant/reasoning chunks are merged before counting. The response carries `seqStart`, `seqEnd`, `sourceSeqRanges`, and `collapsed` so clients can advance sequence cursors without rendering delta rows, plus optional `totalCount` (read in O(1) from stored metadata) so consumers such as remote `get_agent_activity` can report the total active projected count without scanning history.

The app applies live events in history order. A row that directly follows the loaded end is applied
at once, also while a read is on its way, so a chat that missed nothing keeps streaming. The first
row that does not follow waits in the stream queue with everything that arrives after it. Turn and
permission events have no sequence number, so they keep their place in that queue. Nothing waiting is
shown or saved. A saved copy without a range has no known end, so every live row waits for its first
page. So does a new chat: the app subscribes only after the daemon answers the create, so the prompt
and often the start of the reply are never sent live.

When a page lands, the queue continues from the end that page loaded: rows the page already brought
are skipped and the rest are applied. Only a chat that is caught up asks for missing rows. While a
catch-up is owed or running, a row that skips ahead is expected, because the rows before it are
still on their way.

A waiting row is dropped only when the rows before it no longer exist, as when the daemon lost its
last rows to a power loss. The proof is a read after the loaded end that was sent after the row
arrived and moved the end nowhere. Identical reads in flight normally share one answer, so this read
is always sent on its own. Any other read, such as one a newer catch-up has replaced, can predate the
row and drops nothing.

A failed read changes nothing in the queue. If rows are waiting, the app repeats the read once by
itself, then shows the error with Retry. A successful read earns the chat another automatic repeat. A
read that failed because the connection dropped is left to the reconnect, which reads again anyway. A
read that is never answered fails after the client's 60-second request timeout.

A chat keeps at most `MAX_WAITING_STREAM_EVENTS`. Past that it keeps the newest row, which is still
ahead of the loaded end and so has the others read again.

When live delivery detects a sequence gap, the app fetches `direction: "after"` its end cursor. If
the daemon responds with `hasNewer: true`, the app immediately fetches the next page from
`endCursor`. Gap recovery is complete only when `hasNewer: false`.

A chat that was empty when it last caught up has no end cursor to compare a live row against. Such a
row starts coverage only if it is the epoch's first row, seq 1. A later row means the chat missed the
rows before it, such as a prompt sent while the app was offline, so that row waits and the app recovers
after seq 0. Coverage started at that later row would make the resume page look already applied, and
the chat and its replica cache would keep only the end of the reply. A recovery that waits behind a
running catch-up starts after whatever that catch-up applied, because the app applies a forward page
row by row and an older cursor repeats rows.

A live row whose epoch differs from the local cursor is a rewind or replacement this client never
saw as an invalidation, not a stale row. The app recovers like a gap: it asks `after` its own
cursor, and the daemon answers that stale epoch with a reset tail. Dropping the rows without asking
would leave the chat on pre-rewind history while the new epoch streams.

Initialization timeouts guard lack of catch-up progress, not the full multi-page sync. A successful page that queues the next `after` page refreshes the watchdog.

Opening or resuming an agent fetches the latest available turns with a soft target of 40
projected items. Backward pages extend back to the start of a turn and stop before the cursor,
while prompt-jump windows (`mergeWindow`) also extend forward to complete the target turn.
There is no per-turn cap: a large run can exceed the target. Local history mounting uses the
same boundaries so revealing older rows does not change the collapse state of a turn already
displayed.

`wholeTurns` is a preference negotiated once at the client fetch boundary. Hosts advertising
`features.wholeTurnTimeline` receive it; other hosts receive the existing item-based request.
Reading history remains available on older hosts, whose pages can still split turns. Forward
catch-up stays incremental, but its reset snapshot honors a supported whole-turn request.
Source coverage still includes interleaved tool updates.

Canonical IDs define runs. With missing IDs, human prompts, heartbeats and typed received
agent messages each start a fallback turn. This deterministic fallback is shared by paging
and presentation; it cannot recover historical batching or steering. An underfilled viewport
auto-loads older history until the viewport fills, history is exhausted, the leading folded
turn is partial (cut across pages), or loaded history reaches the client auto-load budget
(item count, recursive payload byte estimate using UTF-8 string lengths with a depth-12 cutoff,
or consecutive remote auto-fill pages). When auto-loading stops on a cut turn, the viewport
reveals and shows a Load earlier control above the first row. The control stays disabled while
a painted cache is waiting for host sync so it cannot trigger a dead click. Further history is
user-driven.

In Collapse turns, every finished turn that has a reply and work folds behind a summary row
whether or not its prompt is loaded, keyed by `turn:<turnId>` (or the reply ID when `turnId`
is absent) so open/fold state survives older pages arriving. A leading promptless folded turn
below unloaded history (`hasOlder`) shows plain tool counts alongside a separate Partial
indicator.

The retry the user presses in the sync-error callout is a fallible
user action and owns its pending state: `retrying` is a status the sync model publishes, not a React
boolean, so the button reports in-flight and the callout returns to `error` when the attempt fails.

Reaching the history-start threshold loads one older page and preserves the visible content anchor.
Cursor progress does not trigger another page. The user must leave and return to the threshold unless
the anchored page still leaves the viewport at history start and loaded history remains within the
auto-load budget; otherwise pagination stops and leaves the Load earlier control available.

## Durable item anchors

Provider message IDs are not guaranteed for every displayed item. Paseo-generated system errors are one example. Rendered item indices are not durable either because pagination and projection can merge source rows.

Actions that address a point in chat history, such as Fork, use the daemon timeline `epoch` plus the projected item's `seqEnd`. The app carries that position on the rendered assistant item for both live and fetched history. The item also keeps the seq its row starts at, which never changes and is the row's key in the client. A live chunk that extends a row moves only the item's latest position.

The daemon validates the epoch and locates the projected item at the selected position. A fork
includes projected items through that checkpoint. A tool call that started before the checkpoint
and changed after it, such as background work that outlives a reply, is copied as still running:
the projection keeps only its latest payload, so its state at the checkpoint can't be read back.
Plugin cards are not copied. A position from another epoch, or one that is gone, is refused;
forking the current context remains available.

## Resume behavior

Opening, reconnecting, and returning from app background establish whether the chat is current.
Switching between continuously subscribed open chats needs no fetch. Focus alone does not mutate
timeline state; the response is compared with the local authoritative range first.

A chat with a cached cursor asks the daemon first. The `agent.timeline.set_subscription.request`
that attaches the chat carries its `{ epoch, seq }`, and the response answers `current` or `behind`
per chat. The daemon attaches before it compares, and the client drops messages for a subscription
until the response names it. A chat the daemon sent anything about before the response therefore
answers `behind`, even if its cursor matched when it was compared. `current` means the agent is loaded, the epoch matches, and the cursor is at the
head; it completes catch-up with no fetch. The response carries the agent row for each `current`
chat, because the timeline fetch is also what refreshes that row and the replica cache stores only
part of it. `behind`, or no entry, runs the bounded catch-up. The subscribe handler never loads an
agent, so an agent the daemon has not loaded answers `behind` and resumes in that fetch. Hosts without `features.timelineFreshnessCheck` get no cursors and always fetch.

A chat with no history, in memory or in a synchronous cache read, sends its `tail` fetch right after
the subscribe request, without waiting for the response or for the rest of cache preparation. The
daemon handles the two concurrently, so the fetch can read history before the subscription is
attached, and a row appended in between reaches neither. After the response, the chat therefore
reads once more, after the tail it applied. The chat does not wait on that read to be ready. The
read waits until the chat is on screen and the frame showing the tail has painted, so it does not
compete with list placement; a gap reported by a live row waits with it. A read that finds nothing
new publishes and persists nothing. The early fetch also needs a subscribe request with no cursors:
with cursors the daemon answers after it attaches, and the client drops live rows for a subscription
it does not know yet. A cache that can only be read asynchronously does not count as empty: the chat
waits for the read and resumes from what it finds.

A chat whose history has never arrived still opens with its header and composer when the agent is
known. An offline host or a failed first load is reported where the history would be, so the pane
never claims the chat has no messages and the draft stays editable.

Cached history remains readable during recovery. The chat shows Reconnecting to host while the host
is offline and until a reconnected chat's check answers, so an unchanged chat never shows a second
toast. Returning from background on a socket that stayed connected shows nothing until the check
answers: the chat stayed subscribed, so a slow answer is no reason to doubt it, and a socket that
died without closing fails the foreground liveness probe and becomes a reconnect. Updating messages
appears for a chat that is behind, until the fetch completes, and for an opened chat whose check or
cursorless initial tail catch-up (such as a display-only cache) is still unanswered
`FRESHNESS_CHECK_QUIET_MS` after the subscribe request was sent. That delay measures the daemon, so
it starts at the request: on a cold start the cache read alone can take longer. Socket connectivity
alone cannot certify that the displayed conversation is current. The timeline owner publishes freshness; the view renders it without a toast timer or a
separate resume workflow.

The turn footer in a chat follows its messages, not the agent status. Turn activity comes from the
agent directory and messages from the chat's own catch-up, and either can land first. So the
timeline owner keeps an unsettled turn per chat: the turn its messages were captured during. It is
set when a check or catch-up becomes owed while the turn is open, or when cached messages are
painted that were saved while one was, and it is saved with those messages in the replica. It
carries the turn's start time. While it is set and the agent reads idle, the chat keeps showing that
running turn, with its loader and elapsed timer unchanged, and there is no separate catching-up
footer. The commit that brings the chat current clears it, in the same store write as the rows, so
the final messages and the completed footer land together. A `current` answer is that commit with no
rows. A check in flight keeps the hold, and `behind` keeps it until the fetched rows land. A failed
catch-up clears it too, and the footer takes the true status. Losing the connection is not a failed
catch-up: none can run or fail until the host returns, so the running footer stays beside
"Reconnecting to host" and the check on reconnect resolves it. Releasing it offline would put a
completed footer under messages known to be behind. Surfaces outside the timeline (the sidebar,
tabs, the composer's stop and send controls) read the true status and never see this state. Live
delivery to a current chat needs no hold: `applyStreamEvent` commits queued rows before it applies
turn liveness. In a chat that is behind, rows can wait for a page while their turn's start and end
apply at once. A turn that was open when the chat fell behind is held as above. A turn that started
and ended while the chat was behind is not: until the page lands, the footer shows the last loaded
turn as completed, and the new prompt and reply are missing. Queued prompts are published as
canonical `user_message` rows before `turn_started` and before the queue store removes them, and the
client commits accepted prompt rows synchronously so the prompt enters the transcript and leaves the
queue tray in one store write. When a foreground
turn ends with a replacement or ready queued follow-up already claimed, `turn_completed` (or
`turn_canceled`) and agent snapshots carry `nextTurnPending: true` so turn liveness stays active
through drain and turn start and settles to idle as soon as the claim releases.

The draft-create handoff has the same lifetime: the viewed-timeline owner releases it when the sync
stops owing that chat a catch-up, not when the first authoritative page lands. Releasing it at the
first page leaves a chat this client just created looking hydrated but still catching up, which
shows Updating messages for a conversation that cannot be out of date. Closing the tab ends the
obligation too, so a reopened chat starts from authoritative state instead of a stale optimistic
one; disconnect and backgrounding keep it.

Foregrounding probes a nominally connected session immediately. A healthy response preserves the
socket; a failed three-second probe starts reconnecting without waiting for the background heartbeat
or retry backoff. This cannot keep a mobile socket alive after the operating system suspends it.

- A page of the same epoch whose `window.maxSeq` is not past the local end cursor is an exact display
  no-op, because live rows can pass a page on its way. The app advances synchronization bookkeeping
  without replacing timeline arrays, preserving an upward-scrolled viewport. A rewind adds a row, so
  within an epoch the daemon's end moves back only if it lost its last rows, to a power loss or a
  restored database. A chat that already holds later rows then skips new ones until the sequence
  passes its end or an `after` read answers with a reset.
- A page with newer rows that also covers the loaded history from its first row is
  [upserted](#projected-pages-upsert-by-row). A row the app already holds at the same seq does not
  change.
- Any other page with newer rows, and an epoch change, atomically replaces the loaded history and
  keeps unresolved local submissions. A page that starts later says nothing about the loaded rows
  before it. One of them can have changed since, such as a tool call that finished, and no later
  read after the end would bring that change.
- A saved copy without a range has no end to compare, so its first page always installs.
- Reload agent replaces the loaded history even when the page brings nothing newer. It is how a user
  repairs a chat that shows something the daemon does not have.

The installed tail carries `hasOlder`, so history skipped by a replacement remains reachable through
ordinary backward pagination. A backward page from another epoch is discarded. One that leaves a gap
before the loaded history is kept as a separate retained range, and the chat reports older history
until pagination has loaded the rows between them.

A prompt jump fetches the turns ending at its target. The request asks for rows before
`target.seq + 1`, because `before` is exclusive and the target row must be on the page. The window
becomes a retained range of its own, and rows already loaded in it are updated in place.

A plan approval keeps the original proposal's tool-call identity through resolution and provider
history replay. The pending approval UI can hide that tool from presentation, but the client model
must retain its position. Creating a new history card on rejection places it after the prompt that
rejected it; changing steer-event ordering would also put new assistant output before that prompt.

## Rewind retires rows

A conversation rewind commits a retirement `{ seq, retireFromSeq }`: active rows anchored in
`[retireFromSeq, seq)` leave the conversation, and `seq` is the retirement's own position in the
sequence. The provider children spawned by retired tool calls, and their descendants, are retired
in the same commit. They leave the listing, keep their history, and drop late provider events.

Clients learn of a retirement live through `agent.timeline.rewind`, and on pages through
`retirements`, which lists the retirements whose `seq` lies inside the page's span. The client
drops the rows it holds in that range; rows without a timeline position are unechoed local sends
and stay. Retired ranges and the retirement's `seq` count as covered, so forward cursors advance
through them. Tail, before and prompt-jump pages are served from active rows, so one served before
a retirement the client already applied is stale and is refetched (`viewed-timeline-sync.ts`).

Clients without `timeline_rewind_operations` cannot drop retired rows. For them the session derives
a wire epoch that changes with each retirement, so they take the destructive replacement they
always took on rewind. The shim is tagged `COMPAT(timelineRewindOperations)`.

## Provider child history

Child transcripts use the same [row upsert](#projected-pages-upsert-by-row) as the main conversation. The client
retains rendered items and sequence cursors, never a second cache of source events. Pagination
uses the projected display anchor; live updates advance the source cursor without moving tools.

Clients advertising `projected_subagent_timeline` receive child streams and projected fetches.
Updated clients require `features.projectedSubagentTimeline` for child history; older hosts show
an update-host notice for that pane.
Older clients retain child names/status and receive an upgrade message when opening a child
conversation. This gate affects only the child transcript; it does not gate the connection,
main conversation, or current-context forks. A legacy `canonical` root request still receives
projected items.

## Client replica lifetime

The session projection remains host-scoped for as long as the host is registered. The viewed-timeline
owner wraps cached preparation, network catch-up, accepted timeline application, and persistence
behind one interface. React supplies transport and projection operations without selecting a cache
path or issuing a separate persistence notification.

The viewed-timeline owner also owns how long a transcript stays in memory. A shown chat, a chat with a
mounted panel (a background tab or a retained workspace), and a chat with an unacknowledged
send keep theirs. Of the other active chats, the most recently shown keep theirs, up to
`hiddenTimelineRetentionLimit` in [`resource-budget-tables.ts`](../packages/app/src/constants/resource-budget-tables.ts),
so switching back to one needs no fetch. A new owner over the same session, as after a connection
switch, counts the transcripts already in memory against that limit, in the order the previous owner
last showed them. The limit applies when the opened or shown chats change, before an unmounting
panel has let go, so a chat can stay until the next change.

An archived agent's transcript stays resident only while its chat is shown, for example when it is
opened from History. When an agent is archived, or the active list drops it because its workspace
was archived, the owner releases the transcript unless the chat is shown. It also releases the
transcript when the chat stops being shown.

A chat released for either reason leaves the opened chats. When it is shown again, it reads the
replica cache and catches up again. A history page, live event, or cache read that arrives after the
release is dropped. A chat panel registers itself with `useMountedAgentTimeline`, whether or not its
history has arrived. `useAgentStreamTail` only reads, so a surface that renders a session transcript
outside the chat panel needs both hooks, or the limit can empty it while hidden.

The active-list reconciliation does not release transcripts itself. An archived agent's fresh
history response can arrive before the active-list response that omits it, while the chat is
open in History. Clearing history there would discard rows the user is reading.

An agent counts as archived when the active list omits it, when its row has an archive timestamp,
or when the workspace list omits its workspace. The workspace check matters because a workspace
archive can complete while one of its agents keeps a row with no archive timestamp. Until a list
first hydrates, it marks no agent as archived. Deleting the agent clears the transcript.

Removing the host from the registry is the destructive boundary: it stops the runtime and clears the
session and host-scoped setup state together.

The timeline owner asks durable replica storage for an agent when that agent becomes visible. On a
compact native sidebar, touching a row may pre-read that chat into a single held decoded copy in the
replica cache; the next synchronous read consumes and clears it, and any change to that row or host
clears it first. An
accepted row paints immediately before subscription acknowledgement or timeline fetch. The stored
range describes those exact items: `startSeq` drives older pagination and `endSeq` drives forward
catch-up. The owner requests `after endSeq`, and requests `before startSeq` when the user loads older
history. Code outside the owner does not distinguish cached and network timelines.

The first resume request is bounded. If it reports more newer history, fetch one latest complete-turn tail
instead of replaying every missed page. Live gap recovery still pages forward until current.

A stored chat holds at most its newest 200 items and 2 MiB of UTF-8 payload, envelope included, so
one long chat cannot use up the cache's 32 MiB budget. Both limits are hard: the first stored item
can be in the middle of a turn. A chat whose newest item does not fit is not stored. Over the total
budget, the cache evicts a whole host at a time.

The stored `hasOlder` says that history exists before the first stored item, so it is true whenever
persistence dropped one. It does not depend on the range. A painted chat keeps it across live rows,
and fetches older history only once synchronized.

If older items are left out, or the window contains a discontiguous retained range or presentation
data the cache cannot encode losslessly, persistence drops the range and keeps a display-only tail.
Never slice items while retaining the pre-slice range; that falsely certifies discarded source rows.
A display-only row paints without granting synchronization authority, so the owner uses the ordinary
bounded `tail` bootstrap.

Live rows that follow a painted copy extend its range and are saved with it. The chat stays
unsynchronized until a page or a `current` answer confirms it. The cache does not persist sync
generation or unreconciled local submissions.

Every daemon-derived live item carries its timeline epoch and sequence position. Bootstrap
replacement keeps only positioned rows newer than the page it installs, while unresolved local
user presentations identify themselves by having client identity without a timeline position. This
prevents a page from duplicating rows it already covers without coupling display continuity to the
shorter-lived submission registry. Unreconciled local presentations are not persisted in the durable
replica cache.

## Selective and legacy delivery

The app chooses one delivery policy from `server_info.features.selectiveAgentTimeline`:

- Selective daemons receive the chats this session has opened, plus any visible agent pane. A chat
  enters that set the first time the user opens it and leaves when its tab closes, when its
  transcript is [released](#client-replica-lifetime), or when the session ends. Switching
  workspaces, evicting a retained view, app backgrounding, and reconnect do not by themselves
  remove it.
  Restored workspace layout is a release signal, never a source. It carries a tab for every chat the
  user has ever opened on the host, and a catch-up fetch resumes its agent on the daemon, so
  subscribing from layout spawns a provider session per historical tab at every launch and stamps
  every one of those workspaces as just used (see
  [agent lifecycle](agent-lifecycle.md#workspace-activity)). Visible chats get the first catch-up
  attempt; the rest follow when those attempts settle, including failures, so a failed visible chat
  does not starve background recovery. Split panes catch up together. Hidden chats update the
  replica; on web their retained presentation stays suspended until revealed, on native it keeps
  rendering. Revealing a chat reads the current store and preserves its local UI state.
- Legacy daemons keep globally streaming agent timelines. Visibility still triggers the existing
  authoritative catch-up, but the app does not issue selective-subscription RPCs.

This policy is owned by `viewed-timeline-sync.ts`; downstream reducers do not branch on daemon
version.

## Projected pages upsert by row

A projected page carries whole rows in their latest state. Replacement, forward, backward and
prompt-jump pages differ only in which seqs they may add to the loaded coverage. All four then upsert
rows through `packages/app/src/timeline/projected-rows.ts`:

- A row is keyed by its epoch and the seq it starts at. A live prefix that started later than its
  row is matched through `sourceSeqRanges`. Submissions the host has not positioned match by client
  message ID, or as the pending provider switch.
- The newer seq wins, whatever order pages and live events arrive in. The mounted item keeps its ID.
- Neighboring rows are never joined, at a page seam or inside a page. Two replies with the same text
  or the same turn are two rows.
- A forward page also reports rows that changed but start before the loaded history. They are not
  inserted; the older page that owns them brings the latest state.

Live events carry text deltas. `seqStart` on `agent_stream` names the row an event belongs to, so a
delta extends that row and no other. When the row starts before the loaded history, the event
advances the cursor and adds nothing to the chat. Daemons that do not send `seqStart` leave the app
to infer the row from the message ID, the turn and the last item.

Hosts that predate projected pages answer with raw chunks (`projection: "canonical"`), so one reply
can be cut by a page boundary. `packages/app/src/timeline/canonical-timeline-seam.ts` joins the two
halves when their seqs are adjacent, their turn is the same and their message IDs do not conflict.

The daemon stores a compaction as two rows, `loading` and `completed`, with no shared id, so the two
can arrive on different pages. The client joins a completion to the nearest earlier start in the same
turn and the same contiguous loaded range. A start with no completion stays open; an interrupted or
failed attempt never gets one.

Every path that sends a message to an agent — composer send, dictation accept-and-send, queued
send-now, and the host runtime's automatic queue drain — goes through
`dispatchComposerAgentMessage` with a submission writer. There is no second transport for the same
product action: calling `client.sendAgentMessage` directly skips the submitted row and the pending
footer, and permanently drops attachments because the daemon does not echo them back.

A submitted prompt is one `UserMessageItem` row. That row is the authoritative local presentation:
its stable identity, text, timestamp, images, and attachments do not change when the provider
acknowledges it. Submission lifecycle is a separate record keyed by agent, not another row shape.
The transaction registry records two independent settlement facts: canonical acknowledgement and RPC
settlement. Canonical acknowledgement retires optimistic activity immediately. When both facts are
known, whichever arrives second deletes the record. A canonical acknowledgement that arrives first
prevents a later transport error from rolling back a prompt already observed.

The daemon's accepted response waits for the correlated run start and guarantees that the canonical
submitted row has been recorded. It publishes the accepted turn's liveness before that row, so the
client applies authoritative activity before canonical acknowledgement retires optimistic activity.
Timeline render batching does not delay lifecycle application. Directory status never settles a
submission. Overlapping sends settle independently rather than collapsing to one newest pending
message.

Daemons advertising `server_info.features.canonicalSubmittedPrompts` guarantee that every accepted
human prompt carrying a client message id is recorded and streamed as a canonical `user_message` with that
same id. This includes daemon-handled commands that do not allocate a foreground turn; their submitted
row is recorded before handler output. The app tracks submission transactions only for hosts with this
capability. Older hosts keep the shipped untracked optimistic-row behavior and roll that row back on RPC
rejection.

Turn activity has one client-side replica. Lifecycle events can attach `turnId`, and agent snapshots can
expose `activeTurn: { turnId, startedAt } | null`. An identified terminal cannot close a different
identified turn; an unnamed legacy terminal can close the current turn. Snapshots, stream events,
cancellation requests, and every visible surface update the same per-agent record. The snapshot covers
both user-started foreground turns and autonomous provider turns;
foreground control ownership remains a separate daemon concern. Cancellation request identity is stored
with that record rather than in a React component, so an old request cannot clear a newer one. Submissions
remain a separate pre-turn registry and retire on canonical acknowledgement.

Every canonical run owns a visible turn, including heartbeats and agent notifications.
Notifications delivered during a run stay inside it; batched notifications share the run
that starts or accepts them. Received messages retain sender attribution, while lifecycle
notifications remain visible events. Collapse, timing and locally mounted history share
these boundaries.

Agent-message markup belongs to the daemon's `agent/agent-messages` boundary. Prompt delivery encodes
provenance; acceptance, provider echoes, import, and replay share its projection. The delivery ID is
also the projected call ID, so a provider echo cannot create a second row. Sender IDs are opaque and
do not imply local ownership or authorization. Capture the sender title at delivery: archived or
removed senders must remain understandable without a live directory lookup.

Each delivered message keeps its text first and ends with a `<paseo-message … length="N"/>` marker.
Text at character 0 stays the sender's, so a provider still reads a slash command there, and bodies
are never escaped. `length` bounds the text before the marker, so marker syntax inside a body cannot
split it, and a batch splits back into rows by reading markers from the end. A person's prompt gets a
marker only when it shares a provider turn with other deliveries or contains `<paseo-message` or
`<paseo-system`. Transcripts written before markers open with a `<paseo-system>` envelope; the
projection still reads those (`COMPAT(leadingPaseoSystemEnvelope)`).

The daemon decides whether a delivery is a message or a tool call, and clients render what it sends:

- A person's text is a `user_message`. The daemon stamps `author` (`accountId`, `label`,
  `avatarRevision`) from the account of the session that sent it, never from the request. The author
  travels with the message through the queue (`agent_message_queue_items.author_json`) and onto its
  timeline row, so a provider echo, a restart and a replay all keep it. Peer messages and schedule
  fires are never a person's, so they get no `author`.
- A peer message is an `agent_message` tool call whose `agentMessage` carries sender and text. An
  agent is not an account, so it never rides on `user_message`'s `author`; clients present the tool
  call as a "Sent by" bubble.
- Lifecycle notifications (`agent_finished`, `agent_errored`, `agent_needs_permission`,
  `agent_closed`), schedule fires (`heartbeat`), and change-request updates
  are plain tool calls. `plain_text` detail carries the sender in `label`, the body in `text`, and
  the icon. Clients render the heading from the tool name, so no notification event reaches them.

`isTimelineTurnTrigger` (`packages/protocol/src/timeline-turn.ts`) lists the delivered tool names that
start a turn. Add a name there when the daemon projects a new delivery. Rows that older daemons stored
with notification `agentMessage` metadata are rewritten to the plain call at presentation
(`COMPAT(agentNotificationMetadata)`). Stream reduction and disk-cache serialization preserve the
payload without rendering it.

The compatibility boundary for older daemons is snapshot normalization: running/idle status becomes an
anonymous active turn or idle state once, and downstream code consumes the same activity shape. The app
does not combine anonymous lifecycle events, timestamps, timeline rows, and resume coverage to infer a
second running state. Disconnect preserves the last replicated turn until cache or network hydration
advances it; replica removal remains the destructive close boundary. Elapsed time comes only from turn
liveness, never from submission records or whichever timeline rows happen to be mounted.

For human prompts, the daemon records one canonical submitted user row at acceptance. Its wire `messageId` is the
submission's `clientMessageId`, so the row is born with its final identity and remains immutable on
the wire. A correlated provider echo records the provider's native identity internally without
dispatching another timeline event. Rewind resolves the wire identity to that provider identity at
the provider boundary. Daemon-handled prompts follow the same identity rule.

Content matching is limited to the dated compatibility path for daemon timelines created before
that field existed. Canonical ingestion may match only an explicit unreconciled local candidate;
the draft-create handoff is the one boundary that also permits the legacy canonical twin to have
arrived first. Generic reducers and consumers do not reimplement message identity matching.

Ordinary bootstrap, same-epoch reset, and catch-up replacement preserve unmatched locally submitted
rows because a provider may never echo them. A known epoch change replaces history and
drops acknowledged local rows omitted by the new canonical epoch; every transaction not yet
acknowledged by the provider, and no other local row, crosses that destructive boundary. A cold
reset without an existing epoch is destructive because the client has no continuity anchor.

Tail rows are positioned history, so an unmatched local presentation is appended after the
canonical replacement rather than ordered by timestamps from different machines. The head is a
live overlay: cursorless items stay there during continuity replacement until canonical positions
arrive, while a destructive replacement retains only active submission transactions.

Canonical replacement owns both timeline lanes. A matching local row keeps its presentation ID and
payload while taking the canonical row's ordered position. No row may be returned in both lanes.

## Relevant code

- Server owned history: `packages/server/src/server/agent/timeline/`
- Server live stream forwarding: `packages/server/src/server/session.ts`
- App sync planning: `packages/app/src/timeline/timeline-sync-plan.ts`
- App viewed-agent synchronization: `packages/app/src/timeline/viewed-timeline-sync.ts`
- App stream/timeline reducer: `packages/app/src/timeline/session-stream-reducers.ts`
- App projected row upsert: `packages/app/src/timeline/projected-rows.ts`
- Arrival-order tests: `packages/app/src/timeline/arrival-orders/` replays chats in the orders live
  events, subscribe answers and pages can reach the app, and checks the chat shown and saved. Change
  what the daemon sends or when, and change its simulated daemon with it.
- Session wiring: `packages/app/src/contexts/session-context.tsx`
