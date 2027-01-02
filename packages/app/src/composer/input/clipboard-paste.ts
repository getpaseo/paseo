import type { SelectedFile } from "@/attachments/selected-file";
export function largePasteFile(text: string): SelectedFile | null {
  if (text.length < 5000) return null;
  return {
    fileName: `pasted-text-${Date.now()}.txt`,
    mimeType: "text/plain",
    readBytes: async () => new TextEncoder().encode(text),
  };
}
