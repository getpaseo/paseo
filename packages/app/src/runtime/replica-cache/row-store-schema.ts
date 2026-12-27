export const REPLICA_ROW_STORE_SCHEMA_VERSION = 1;

export const REPLICA_SINGLETON_ROW_ID = "singleton";

/**
 * The rows a host's directory is made of. They are replaced together and described by one
 * checkpoint. Every other kind is stored and replaced on its own.
 */
export const REPLICA_DIRECTORY_ROW_KINDS = ["agent", "checkpoint", "project", "workspace"] as const;

export type ReplicaDirectoryRowKind = (typeof REPLICA_DIRECTORY_ROW_KINDS)[number];

const directoryRowKinds: ReadonlySet<string> = new Set(REPLICA_DIRECTORY_ROW_KINDS);

export function isDirectoryRow(row: { kind: string }): boolean {
  return directoryRowKinds.has(row.kind);
}
