# Chat footer items

Install this directory as a plugin. Any running agent shows a live banner at the bottom of its
scrolling chat with a link to a plugin screen.

The component reads its own state with `useAgent(agentId, selector)`, returns `null` when it has
nothing to show, and supplies its own padding and card chrome inside the raw bounded chat-column
canvas.

See the [reference](../../public-docs/plugins/reference.md#chat-footer-items).
