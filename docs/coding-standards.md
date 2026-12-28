# Coding standards

AI-written code hedges. It covers every case, layers over old code and scatters uncertainty. Commit to a shape, a boundary and a name. For tests, see [testing.md](testing.md).

## Shape

- Validate at the boundary (network, IPC, user input, files), then trust the type.
- Distinct states get a discriminated union. Each concept has one canonical type.
- Fail explicitly. Never substitute something else for what the caller asked for.
- Every fallible user action has [pending, success and failure UI](testing.md#fallible-user-actions).
- An advertised capability means the runtime can perform it now, not that a handler exists.

## Change

- Reshape instead of layering. A new wrapper, bypass flag or duplicate helper means the design needs to change.
- A refactor keeps behavior, migrates every caller and removes the old path.
- Add an abstraction only for a current need. Two adapters make a real seam. One does not.

## Modules

- A directory is a module with one public surface. Do not add `index.ts` barrels that only re-export.
- Give a new feature a home before you write it. If placement is unclear, ask.
- The same `provider`, `kind` or `status` branched on in three files is a policy table.

## React

- React renders and dispatches. Transitions belong to a model or reducer.
- Server state goes through React Query.

### Retained panel measurements

A hidden retained panel uses `display: none`, so it measures zero. That is never a real layout. Keep the last valid geometry, and enforce this at the measurement boundary that every trigger shares.

## Comments and scripts

- A comment says why. Delete one that only says what.
- Bash scripts use `#!/usr/bin/env bash`, because NixOS has no `/bin/bash`.
