export function createClipboard(clipboard) {
  const getStringAsync = () => clipboard.getString();

  async function setStringAsync(value) {
    clipboard.setString(value);
    return true;
  }

  async function hasStringAsync() {
    return (await getStringAsync()).length > 0;
  }

  async function hasImageAsync() {
    return clipboard.hasImage();
  }

  async function getImageAsync(options) {
    const format = options?.format;
    const image = format ? await clipboard.getImage(format) : await clipboard.getImage();
    if (!image) {
      return null;
    }
    return {
      data: `data:${image.mimeType};base64,${image.data}`,
      size: { width: image.width, height: image.height },
    };
  }

  async function setImageAsync(base64Image) {
    return clipboard.setImage(base64Image);
  }

  return {
    getStringAsync,
    setStringAsync,
    hasStringAsync,
    hasImageAsync,
    getImageAsync,
    setImageAsync,
  };
}
