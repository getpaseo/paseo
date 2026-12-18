import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

/** How many lines the sidebar summary takes: one, or two once its values wrap. */
export type UsageSummaryLines = 1 | 2;

const PersistedSummaryLinesSchema = z.object({ lines: z.union([z.literal(1), z.literal(2)]) });
type PersistedSummaryLines = z.infer<typeof PersistedSummaryLinesSchema>;

interface UsageSummaryLinesState extends PersistedSummaryLines {
  remember: (lines: UsageSummaryLines) => void;
}

/**
 * The line count the sidebar Usage item last settled on, kept on the device: the summary's one or
 * two lines, or one for the plain Usage row. It depends on reports that are not there on a cold
 * load, so the placeholder reserves the last one and the item lands without moving the footer.
 */
export const useUsageSummaryLines = create<UsageSummaryLinesState>()(
  persist<UsageSummaryLinesState, [], [], PersistedSummaryLines>(
    (set) => ({
      lines: 1,
      remember: (lines) => set((state) => (state.lines === lines ? state : { lines })),
    }),
    {
      name: "usage-summary-lines",
      storage: createValidatedPersistStorage(AsyncStorage, PersistedSummaryLinesSchema),
      partialize: ({ lines }) => ({ lines }),
    },
  ),
);
