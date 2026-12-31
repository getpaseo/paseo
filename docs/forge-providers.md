# Forge providers

Paseo's forge layer is a registry/manifest system. Shared protocol messages carry neutral/open facts,
the server adapter owns behavior, and the app owns presentation and runtime interpretation.

- Prefer a local plugin (`addForgeServerProvider` / `addForgeClientProvider`, see
  [the plugin reference](../public-docs/reference/plugins.md#add-a-git-forge-provider)) for private,
  vendor-specific, or independently shipped Forges.
- Use built-in modules below when Paseo ships and maintains the Forge or needs custom client panes.
- Shared Forge plugin data shapes and Zod result schemas live in `packages/plugin/src/forge.ts`
  (single source of truth validated by `packages/server/src/server/plugins/forge-validation.ts`).
- Plugin adapters register into each daemon's `ForgeRegistry` and each host's `ClientForgeRegistry`
  (never process-global maps) and detach on reload, disable, remove, crash, or shutdown.

## Registry invariants

- Do not add a typed union arm to the protocol.
- Do not add a central icon, color, URL or facts map, or a server union of fact types.
- App logic and app views register separately. Logic never imports views.

## Forge-neutral rules

- Unknown or mismatched forge facts render neutrally. An old client must still show the change request.
- Keep provider vocabulary out of the normalized check status. Refine it with shared traits.
- `forgeSpecific.forge` names the facts family, not the brand. Forgejo and Codeberg emit `gitea`.
- If a forge cannot fill a required field, widen the shared interface instead of faking a value. Then check every existing forge and caller.

## Gotchas

- GitHub polling shares one account-wide GraphQL budget. Never add a per-target GitHub request to the poll path.
- The manifest's cloud hosts are not a self-host allowlist. Follow [forge host trust](../SECURITY.md#forge-host-trust) when you add a probe.
