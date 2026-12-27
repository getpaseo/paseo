import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

/** What users can set on Antigravity and on each instance of it. */
export const antigravitySettings = z.object({ autoRefreshUsage: z.boolean().default(false) });

export const antigravityInstance: ProviderInstanceHooks<z.infer<typeof antigravitySettings>> = {
  instanceSettings: {
    schema: antigravitySettings,
    fields: [
      {
        type: "toggle",
        key: "autoRefreshUsage",
        label: "Refresh usage automatically",
        description:
          "Runs agy usage every 15 minutes. When off, usage updates only when you click Refresh.",
        default: false,
      },
    ],
  },
};
