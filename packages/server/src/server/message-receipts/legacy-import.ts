import type { Logger } from "pino";

import { importLegacyFiles, type LegacyImportCounts } from "../receipt-lifecycle.js";
import { MessageReceiptSchema, type MessageReceiptsTable } from "./receipts-table.js";

// COMPAT(messageReceiptJsonImport): added in v0.23.0, remove after 2027-06-22 once no host
// upgrades from a daemon that kept message receipts in JSON.
export function importLegacyReceipts(input: {
  directory: string;
  table: MessageReceiptsTable;
  cutoffMs: number;
  logger: Logger;
}): Promise<LegacyImportCounts> {
  const { directory, table, cutoffMs, logger } = input;
  return importLegacyFiles({
    directory,
    logger,
    suffix: ".json",
    read: ({ name, contents, mtimeMs }) => {
      const receipt = MessageReceiptSchema.parse(JSON.parse(contents));
      if (mtimeMs < cutoffMs && receipt.state === "completed") return null;
      return { key: name, receipt, updatedAtMs: Math.trunc(mtimeMs) };
    },
    insert: (receipts) => table.importReceipts(receipts),
  });
}
