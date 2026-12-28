# Markdown matcher plugin example

Makes ticket and incident IDs pressable wherever Paseo renders a host's Markdown.

```bash
paseo plugin add /absolute/path/to/paseo/plugin-examples/markdown-matcher
```

Ask an agent to reply with `Fix ENG-123 before INC-4821 recurs` as plain text.

- **ENG-123** looks like a link and opens `https://example.com/tickets/ENG-123`.
- **INC-4821** has the warning color on a raised background and opens the incident screen. The
  screen names the context the press came from.
- An ID inside `backticks`, a code block, or a Markdown link stays as it was.

Both matchers are in `index.client.tsx`. The incident screen renders Markdown, so its IDs are
pressable too (`client/incident.tsx`).
