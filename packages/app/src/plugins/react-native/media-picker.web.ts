import type {
  PickFilesOptions,
  PickImagesOptions,
  PickedFile,
  PickedImage,
} from "@getpaseo/plugin/client/react-native";
import { bytesToBase64, toPickedFile, toPickedImage } from "./picked-media";

function chooseDomFiles(multiple: boolean, accept?: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = multiple;
    if (accept) input.accept = accept;
    input.addEventListener("change", () => resolve(Array.from(input.files ?? [])), { once: true });
    input.addEventListener("cancel", () => resolve([]), { once: true });
    input.click();
  });
}

export async function pickFiles(options: PickFilesOptions = {}): Promise<PickedFile[]> {
  const multiple = options.multiple === true;
  const files = await chooseDomFiles(multiple);
  return (multiple ? files : files.slice(0, 1)).map((file) =>
    toPickedFile({
      fileName: file.name,
      mimeType: file.type,
      byteLength: file.size,
      readBytes: async (offset, length) =>
        new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
    }),
  );
}

export async function pickImages(options: PickImagesOptions = {}): Promise<PickedImage[]> {
  const multiple = options.multiple === true;
  const files = (await chooseDomFiles(multiple, "image/*")).filter((f) =>
    f.type.startsWith("image/"),
  );
  const limit = multiple ? options.limit : 1;
  const chosen = limit ? files.slice(0, limit) : files;
  const images = await Promise.all(
    chosen.map(async (file) => {
      const [buffer, bitmap] = await Promise.all([file.arrayBuffer(), createImageBitmap(file)]);
      const { width, height } = bitmap;
      bitmap.close();
      const base64 = bytesToBase64(new Uint8Array(buffer));
      const mimeType = file.type || "image/png";
      return toPickedImage({
        uri: `data:${mimeType};base64,${base64}`,
        base64,
        mimeType: file.type,
        fileName: file.name,
        width,
        height,
      });
    }),
  );
  return images.flatMap((img) => img ?? []);
}
