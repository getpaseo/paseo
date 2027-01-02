export function isImageFilePath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase();
  return ext
    ? ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif"].includes(ext)
    : false;
}

export function shouldRenderImageDiff(file: { path: string; status?: string }): boolean {
  return (file.status === "binary" || file.status === "too_large") && isImageFilePath(file.path);
}
