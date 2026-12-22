import type { Logger } from "pino";

import { importLegacyFiles, type LegacyImportCounts } from "../receipt-lifecycle.js";
import {
  CreationReceiptSchema,
  isFinishedReceipt,
  type CreationReceiptsTable,
} from "./receipts-table.js";

// COMPAT(creationReceiptJsonImport): added in v0.23.0, remove after 2027-06-22 once no host
// upgrades from a daemon that kept creation receipts in JSON.
/** Imports `<identity>.json` receipts, then the `<hash>.claim` files of those it kept. */
export async function importLegacyCreations(input: {
  directory: string;
  table: CreationReceiptsTable;
  cutoffMs: number;
  signal: AbortSignal;
  logger: Logger;
}): Promise<LegacyImportCounts> {
  const { directory, table, cutoffMs, signal, logger } = input;
  const kept = new Set<string>();
  const counts = await importLegacyFiles({
    directory,
    signal,
    logger,
    suffix: ".json",
    read: ({ name, contents, mtimeMs }) => {
      const receipt = CreationReceiptSchema.parse(JSON.parse(contents));
      if (mtimeMs < cutoffMs && isFinishedReceipt(receipt)) return null;
      kept.add(name);
      return { identity: name, receipt, updatedAtMs: Math.trunc(mtimeMs) };
    },
    insert: (receipts) => table.importReceipts(receipts),
  });
  if (kept.size > 0) {
    await importLegacyFiles({
      directory,
      signal,
      logger,
      suffix: ".claim",
      read: ({ name, contents }) =>
        kept.has(contents) ? { claimHash: name, identity: contents } : null,
      insert: (claims) => table.importClaims(claims),
    });
  }
  return counts;
}
