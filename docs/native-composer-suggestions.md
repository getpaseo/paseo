# Native composer suggestions

The Electron desktop app has an opt-in **Settings → General → Show text composer**
setting. It is off by default and currently supports Claude and Codex. Mobile does
not expose the setting or subscribe to suggestions.

After a successful agent turn, a native suggestion may appear as the empty message
input's placeholder. **Tab** copies it into an editable draft. It does not send a
message. Existing input, attachments, running turns, voice mode, and terminal mode
suppress the suggestion. IME composition and open autocomplete retain their normal
keyboard behavior.

## Provider integration

This follows Orca's native-provider approach. Paseo does not configure a separate
prediction model or require another API key.

- **Claude:** launches the existing Agent SDK query with `promptSuggestions`,
  receives `prompt_suggestion` events, and pauses suggestions when the final reader
  leaves. Requires Claude Code 2.1.280 or newer for native pause support. Enabling
  the setting on an existing query takes effect on a subsequent safe launch; it
  never restarts a foreground task or a runtime that owns background work just to
  enable suggestions. Claude itself may suppress suggestions, including on its
  first turn or in plan mode.
- **Codex:** calls the existing app-server's `thread/sample` after completion,
  using the native turn ID as `expectedTurnId`. The short sampling instruction asks
  for the next user message, without tools or continuation of the task. Sampling
  is disabled in plan mode. A CLI without this method keeps normal chat behavior
  and is not asked again until the process reconnects.

Native generation may consume additional provider quota. Suggestion text stays out
of the conversation timeline and is never automatically submitted.

## Delivery and lifetime

The optional `server_info.features.nativeComposerSuggestions` capability gates
client requests. `agent.composer_suggestions.set.request` registers or removes one
reader, with a matching `.response`. `agent.composer_suggestion` delivers an
ephemeral suggestion or clears it. Delivery belongs to the requesting connection
through the existing owned-subscription mechanism; source disconnect releases it.

Only the active desktop composer subscribes. Multiple readers share one provider
sample for a completed turn. A new send, turn, failure, cancellation, final-reader
removal, or session closure invalidates pending results. Suggestions are neither
persisted nor replayed on reconnect.
