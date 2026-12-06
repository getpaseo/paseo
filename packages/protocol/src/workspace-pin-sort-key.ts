import { z } from "zod";

export const MAX_WORKSPACE_PIN_SORT_KEY_LENGTH = 256;

// A key is compared by ASCII code unit on every client.
export const WorkspacePinSortKeySchema = z
  .string()
  .min(1)
  .max(MAX_WORKSPACE_PIN_SORT_KEY_LENGTH)
  .regex(/^[ -~]+(?![\s\S])/);
