import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { isWeb } from "@/constants/platform";

export class BotExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BotExportError";
  }
}

export async function exportBotText(fileName: string, contents: string): Promise<void> {
  const bytes = new TextEncoder().encode(contents);
  if (isWeb) {
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return;
  }
  const directory = Paths.cache ?? Paths.document;
  if (!directory) throw new BotExportError("No export directory is available");
  const file = new File(directory, fileName);
  file.create({ overwrite: true });
  file.write(bytes);
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(file.uri, { mimeType: "application/json", dialogTitle: fileName });
  }
}
