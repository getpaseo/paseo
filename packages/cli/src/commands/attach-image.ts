import { attachLocalImage } from "@getpaseo/server/image-attachments";
import { expandUserPath } from "../classify.js";
import type { CommandOptions, SingleResult } from "../output/index.js";

export async function runAttachImage(
  file: string,
  options: CommandOptions,
): Promise<SingleResult<{ markdown: string }>> {
  if (options.daemonTarget.kind !== "instance")
    throw new Error("Image attachments require a local home");
  const markdown = await attachLocalImage(expandUserPath(file), options.daemonTarget.home);
  return {
    type: "single",
    data: { markdown },
    schema: { idField: "markdown", columns: [], renderHuman: () => markdown },
  };
}
