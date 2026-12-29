export const supportsImageContextMenu = false;

export async function copyImageFromUri(_uri: string): Promise<void> {
  throw new Error("Image context menu copy is not supported on this platform");
}

export async function saveImageFromUri(
  _uri: string,
  _suggestedFileName?: string | null,
): Promise<string | null> {
  return null;
}
