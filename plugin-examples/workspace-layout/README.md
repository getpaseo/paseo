# Workspace layout plugin example

Three features that read and arrange a workspace's panes and tabs.

```bash
paseo plugin add /absolute/path/to/paseo/plugin-examples/workspace-layout
```

- `/aside <message>` in an agent's composer starts a child agent and opens its chat as a tab in
  the Explorer (`client/aside.ts`).
- **Review layout** in the Command Center puts the agent's chat on the left and a review panel on
  the right, with Diff and Findings ready (`client/review.tsx`). The findings are the repository's
  `TODO` and `FIXME` lines.
- **Show outline** in the Command Center opens an Explorer panel with the Markdown headings of the
  focused file (`client/outline.tsx`).

`index.server.ts` and `server/files.ts` read the files: the plugin SDK has no file read.
