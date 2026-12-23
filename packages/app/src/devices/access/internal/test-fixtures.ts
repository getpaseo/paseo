import {
  ACCESS_PERMISSION_PRESETS,
  type AccessAccountEntry,
  type AccessCredentialSummary,
} from "@getpaseo/protocol/access";

export function credential(
  id: string,
  accountId: string,
  overrides: Partial<AccessCredentialSummary> = {},
): AccessCredentialSummary {
  return {
    id,
    accountId,
    alg: "ed25519",
    publicKeyB64: `key-${id}`,
    label: `${id} device`,
    clientType: "app",
    createdAt: "2026-12-01T00:00:00Z",
    lastUsedAt: "2026-12-19T11:00:00Z",
    revokedAt: null,
    ...overrides,
  };
}

/** A collaborator account, unless the overrides say otherwise. */
export function account(
  id: string,
  credentials: AccessCredentialSummary[] = [],
  overrides: Partial<AccessAccountEntry> = {},
): AccessAccountEntry {
  return {
    id,
    service: false,
    label: id,
    avatarRevision: null,
    permissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
    credentials,
    ...overrides,
  };
}
