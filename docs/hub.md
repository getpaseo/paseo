# Paseo Hub relationship

Hub is opt-in. A user connects one daemon to one Hub with `paseo hub connect`. The user guide is [Hub daemons](../public-docs/hub/daemons.md).

## Boundaries

- The daemon dials the Hub directly. The relay has no part in enrollment, dispatch or reconnects.
- A new relationship has no permissions. `hub.execute` is daemon-wide, not limited to agents that the Hub created.
- A Hub session cannot manage its own relationship or permissions.
- Conversation keys, trigger policy and execution records stay in Hub. None of them enter daemon RPCs.
- When an older host cannot continue an agent, ask for an upgrade. Never create a fresh agent silently.
- Deleting an agent does not free its creation key.

## Compatibility

Paseo Cloud keeps its own copy of the Hub wire schemas and has no build dependency on Paseo. A wire change needs the cross-repository end-to-end run.
