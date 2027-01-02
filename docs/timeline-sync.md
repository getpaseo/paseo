# Timeline sync

Cross-process invariants for owned agent history, live streaming, gap recovery, rewind retirements, and client replica lifetimes. See [chat-timeline.md](chat-timeline.md) for rendering and reveal behavior.

## Core delivery and bounding

- **Two paths:** Live `agent_stream` events provide immediacy; `fetch_agent_timeline_request` is authoritative. Bounded pages never mean partial catch-up: recovery completes only when `hasNewer: false`.
- **Presence is not delivery:** Heartbeats route notifications only. Never gate `agent_stream` correctness on focus or heartbeat state.
- **Item size bounding:** Every item is bounded before entering either delivery path to avoid crossing the 64 MiB outbound WebSocket close limit. Tool calls get 64 KiB and other items 256 KiB. Strings up to 1 KiB survive intact; oversized `data:` URLs are replaced; arrays drop trailing elements without a marker; bounding is idempotent. Sizes are serialized UTF-8 JSON bytes, so the budget also covers wide objects and multi-byte text.
- **Page size bounding:** Every page holds at most 200 rows and 512 KiB, in every direction and for provider children, and always at least one whole row. `limit: 0` and `wholeTurns` stay inside that budget, so a large turn can split across pages. Clients without `bounded_timeline_pages` treat both as complete and still get complete pages (`COMPAT(boundedTimelinePages)`).

## Owned history

History is stored in `paseo.db` ([data-model.md](data-model.md#daemon-database)) and is append-only. Rewind, import, reload, and archive never delete or rewrite a row.

- **Import and verification:** Provider history is imported only when an agent has no history. Reload and Unarchive require matching prompt IDs and text in order; mismatches leave history unchanged and report an error. Existing or retired provider children are never imported again.
- **Delete order:** Remove history and all child scopes before deleting the agent record so a failed delete leaves the agent listed and retryable.
- **Open rewinds:** Resume settles an open rewind before accepting prompts. If resumed history cannot prove the outcome, the rewind stays open and refuses prompts with an unknown-outcome error.

## Cursors, gap recovery, and rewind

- **Who fetches a gap:** Only a caught-up chat fetches missing rows. While a catch-up is owed or running, a row that skips ahead waits, because the rows before it are still on their way.
- **Dropping a waiting row:** Drop it only when a gap read sent after it arrived moves the loaded end nowhere, as after the daemon loses its last rows to a power loss. Never answer a gap read from a request already in flight.
- **Empty chat start rule:** A live row starts coverage on an empty chat only at `seq === 1`. A later seq waits for the rows before it, so missed rows are never skipped.
- **Foreign epoch:** A live row with a different epoch triggers `after` recovery (which returns a reset tail), never a silent drop.
- **Subscribe-with-cursor:** The daemon attaches before comparing `{ epoch, seq }`, and the client drops messages until the ack arrives. Any row sent before the ack therefore forces `behind`. Subscribe never loads an agent.
- **Pagination semantics:** `tail` fetches the latest rows; `before` is exclusive (prompt jumps request `target.seq + 1`); `after` pages forward until `hasNewer: false`. `tail` and `before` split history by where a row starts, so an older row updated recently is not in the tail. Only `after` and live events follow updates.
- **Prompt jumps:** The page budget goes to the target prompt and its reply first, then to earlier rows, so a large earlier turn cannot push the reply off the page.
- **Rewind retirements:** `{ seq, retireFromSeq }` retires `[retireFromSeq, seq)` and spawned child descendants in one commit. Clients without `timeline_rewind_operations` receive a derived wire epoch change instead (`COMPAT(timelineRewindOperations)`).
- **Turn footer hold:** While a check or catch-up is owed during an open turn, the timeline owner holds the running footer until commit clears it (even offline). Other surfaces read true agent status.

## Prompt identity and agent-message markup

- **Single send path:** Every human send must go through `dispatchComposerAgentMessage`. Calling `client.sendAgentMessage` directly skips the submitted row and pending footer and permanently drops attachments.
- **Canonical identity:** Accepted human prompts carrying `clientMessageId` record that exact ID as the immutable wire `messageId`. The daemon stamps `author` from the session account, never the request.
- **Liveness carry-over:** `nextTurnPending: true` keeps turn liveness active across queued follow-up drain until the claim releases.
- **Trailing message markers:** Delivered text starts at character 0 (preserving slash commands), unescaped, with a trailing `<paseo-message ... length="N"/>` marker bounded from the end. Legacy leading `<paseo-system>` envelopes remain behind `COMPAT(leadingPaseoSystemEnvelope)`.
- **Message vs tool call:** Peer messages (`agent_message`) and notifications (`agent_finished`, `agent_errored`, `agent_needs_permission`, `agent_closed`, `heartbeat`, change-request updates) are tool calls, never `user_message.author`. Register new turn-triggering tool names in `isTimelineTurnTrigger`.

## Selective delivery

Restored workspace layout is a **release** signal, never a subscription source. Subscribing from restored layout spawns a provider per historical tab at launch and stamps every workspace as just used ([agent-lifecycle.md](agent-lifecycle.md#workspace-activity)).

## Client replica lifetime

- **Active-list race:** Active-list reconciliation must never release transcripts; a fresh History fetch can arrive before the active list omits the archived agent.
- **Retention hooks:** `useAgentStreamTail` only reads. Surfaces rendering transcripts outside the chat panel must call `useMountedAgentTimeline`, or the hidden retention limit will evict them.
- **Completed turns:** Hosts advertising `features.agentTurnTiming` include `turnTimings` in root timeline pages. These records measure daemon-observed accepted start through completion, failure, or cancellation; they do not require a human prompt. Each page includes only timings referenced by its canonical turn IDs or assistant message IDs. The agent record persists the timings separately from provider history, and stable provider message IDs associate replies after history rehydration. Providers without stable message IDs retain that association only while the canonical turn IDs survive. An unobserved start, an interrupted daemon, or a turn predating recording has no completed timing; clients must not substitute message timestamps or the previous prompt.
- **Persistence bounds:** Stored chats cap at 200 items and 2 MiB UTF-8 inside the 32 MiB whole-host LRU cache ([data-model.md](data-model.md#replica-row-store)). Drop the range and store a display-only tail instead of slicing items with a stale range. Unreconciled local submissions are never persisted.
- **Sync ownership:** Only the viewed-timeline owner releases draft-create handoff (when catch-up completes, not on the first page).

## Projected row upserts

- Rows key by `(epoch, seqStart)`. Newer seq wins regardless of arrival order.
- Neighboring rows never merge at page seams or inside pages.
- A same-epoch `tail` page with `window.maxSeq <= endCursor` is a display no-op (advances bookkeeping only), except on Reload agent, which replaces the loaded history.
- A newer `tail` page merges only if it reaches back to the first loaded row. Otherwise, or on an epoch change, it replaces the loaded history atomically: an earlier row may have changed, and no later `after` read would bring the change.
- Provider child transcripts require `features.projectedSubagentTimeline` and use the same row upsert rules.
