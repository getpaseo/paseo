# Code block renderers

Install this directory as a plugin, then ask an agent to answer with a `csv` or `tsv` code block.
The block becomes a table. Press a column header to sort it.

````markdown
```csv
file,lines
router.ts,412
index.ts,38
```
````

The block stays a normal code block while the agent is still writing it, and when it is not a table:
fewer than two columns, rows of different widths, or quoted fields.

`render` is a plain function that returns an element or `null`. The sort order is state, so it lives
in the component `render` returns.

See the [reference](../../public-docs/reference/plugins.md#code-block-renderers).
