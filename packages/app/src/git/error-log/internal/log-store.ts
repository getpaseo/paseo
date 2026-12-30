import { create } from "zustand";

interface GitErrorLogState {
  /** What Git printed. It stays while the sheet closes, so the closing sheet is not empty. */
  output: string;
  visible: boolean;
  open: (output: string) => void;
  close: () => void;
}

export const useGitErrorLogStore = create<GitErrorLogState>()((set) => ({
  output: "",
  visible: false,
  open: (output) => set({ output, visible: true }),
  close: () => set({ visible: false }),
}));
