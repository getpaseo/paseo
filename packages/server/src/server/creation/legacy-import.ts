import type { Logger } from "pino";

import { importLegacyFiles, type LegacyImportCounts } from "../receipt-lifecycle.js";
import {
  CreationReceiptSchema,
  type CreationReceipt,
  type CreationReceiptsTable,
} from "./receipts-table.js";

// COMPAT(creationReceiptJsonImport): added in v0.23.0, remove after 2027-06-22 once no host
// upgrades from a daemon that kept creation receipts in JSON.
/** Imports `<identity>.json` receipts, then the `<hash>.claim` files of those it kept. */
export async function importLegacyCreations(input: {
  directory: string;
  table: CreationReceiptsTable;
  cutoffMs: number;
  logger: Logger;
}): Promise<LegacyImportCounts> {
  const { directory, table, cutoffMs, logger } = input;
  const kept = new Set<string>();
  const counts = await importLegacyFiles({
    directory,
    logger,
    suffix: ".json",
    read: ({ name, contents, mtimeMs }) => {
      const receipt = CreationReceiptSchema.parse(JSON.parse(contents));
      if (mtimeMs < cutoffMs && isFinished(receipt)) return null;
      kept.add(name);
      return { identity: name, receipt, updatedAtMs: Math.trunc(mtimeMs) };
    },
    insert: (receipts) => table.importReceipts(receipts),
  });
  await importLegacyFiles({
    directory,
    logger,
    suffix: ".claim",
    read: ({ name, contents }) =>
      kept.has(contents) ? { claimHash: name, identity: contents } : null,
    insert: (claims) => table.importClaims(claims),
  });
  return counts;
}

/** The same receipts `CreationReceiptsTable.pruneExpired` may delete. */
function isFinished({ inFlight, snapshot }: CreationReceipt): boolean {
  return inFlight === null && (snapshot.phase === "completed" || snapshot.phase === "failed");
}
