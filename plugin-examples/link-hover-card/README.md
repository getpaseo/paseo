# Link hover card plugin example

Shows a card for GitHub pull request and issue links in place of the address tooltip. It appears
with a mouse or trackpad on web and desktop; touch screens and the experimental GPUI desktop app
show no card.

```bash
paseo plugin add /absolute/path/to/paseo/plugin-examples/link-hover-card
```

Ask an agent to reply with `https://github.com/getpaseo/paseo/pull/1234` as plain text, then rest
the pointer on the link, or focus it with the keyboard.

- The card names the repository and number, and says whether it is a pull request or an issue.
- A reference such as `#12` in a workspace with a GitHub remote gets the card too, because the
  pattern is tested against the address it resolves to.
- Any other link keeps the normal tooltip. Pressing the link still opens it.

The pattern and the card are registered in `index.client.tsx`. The card is in
`client/github-card.tsx`.
