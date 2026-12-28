# Forge providers

A new forge is new files that implement the forge interfaces, plus one entry in each package's registry.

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
