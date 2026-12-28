# Shortcuts plugin example

Actions, keybindings, and the scopes that decide which mounted component answers a key.

```bash
paseo plugin add /absolute/path/to/paseo/plugin-examples/shortcuts
```

- **Mod+Shift+I** opens the Inbox screen from anywhere. The same action is the **Open Inbox** row
  in the Command Center, with its keys beside it (`index.client.tsx`).
- **J** and **K** move through the active list on the Inbox. The screen has two lists; press a
  list to make it active. Typing in the search field types the letters, and the How to decide
  dialog stops the keys while it is open (`client/inbox.tsx`, `client/decision-list.tsx`).
- The **Recent decisions** sidebar row opens a popover with its own list. While it is open, J and K
  move the popover's list (`client/recent.tsx`).
- **Next decision** in the Command Center moves the active list, like J. The action has no `run`,
  so the row reaches the list's handler once the Command Center closes.
- **Compare decisions** in the Command Center opens two decision panels side by side.
  **Mod+Enter** submits the decision in the focused pane only (`client/decision-panel.tsx`).

Every key can be changed in Settings → Shortcuts, under the plugin's name. `<Shortcut>` badges
follow the change.
