import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import type { RenderPickedImageOptions } from "./picked-image-normalizer";

export async function renderPickedImage(
  uri: string,
  options: RenderPickedImageOptions,
): Promise<string> {
  const context = ImageManipulator.manipulate(uri);
  let image: Awaited<ReturnType<typeof context.renderAsync>> | null = null;

  try {
    if (options.resize) {
      context.resize(options.resize);
    }
    image = await context.renderAsync();
    const result = await image.saveAsync(
      options.format === "jpeg"
        ? { format: SaveFormat.JPEG, compress: options.compress }
        : { format: SaveFormat.PNG },
    );
    return result.uri;
  } finally {
    image?.release();
    context.release();
  }
}
