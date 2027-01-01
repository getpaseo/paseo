import { fileUriToPath, pathToFileUri } from "./file-uri";

// Accepts a URI, a plain path, or a `File` / `Directory`.
const pathOf = (value) => fileUriToPath(value?.uri ?? value);
const join = (parts) =>
  parts
    .map(pathOf)
    .join("/")
    .replace(/\/{2,}/g, "/");

function parentDir(filePath) {
  const index = filePath.lastIndexOf("/");
  return index > 0 ? filePath.slice(0, index) : "";
}

export function createFileSystem({ fs, promises, paths }) {
  let nextDownloadPartId = 0;

  function ensureParentSync(targetPath) {
    const dir = parentDir(targetPath);
    if (dir) fs.mkdirSync(dir, { recursive: true });
  }

  function reserveExclusiveSync(targetPath) {
    ensureParentSync(targetPath);
    try {
      fs.writeFileSync(targetPath, "", { flag: "wx" });
      return true;
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      throw error;
    }
  }

  async function ensureParentAsync(targetPath) {
    const dir = parentDir(targetPath);
    if (dir) await promises.mkdir(dir, { recursive: true });
  }

  const cacheDirectory = pathToFileUri(`${paths.appCache}/paseo-gpui/`);
  const documentDirectory = pathToFileUri(`${paths.appData}/paseo-gpui/`);
  const EncodingType = { Base64: "base64", UTF8: "utf8" };
  const Paths = { cache: cacheDirectory, document: documentDirectory };

  async function getInfoAsync(uri) {
    try {
      const stat = await promises.stat(pathOf(uri));
      return { exists: true, isDirectory: stat.isDirectory(), size: stat.size, uri };
    } catch (error) {
      if (error.code === "ENOENT") return { exists: false, uri };
      throw error;
    }
  }

  const makeDirectoryAsync = (uri, options = {}) =>
    promises.mkdir(pathOf(uri), { recursive: options.intermediates });

  const copyAsync = async ({ from, to }) => {
    const target = pathOf(to);
    await ensureParentAsync(target);
    return promises.copyFile(pathOf(from), target);
  };

  const moveAsync = async ({ from, to }) => {
    const target = pathOf(to);
    await ensureParentAsync(target);
    return promises.rename(pathOf(from), target);
  };

  const readAsStringAsync = (uri, options = {}) =>
    promises.readFile(pathOf(uri), options.encoding ?? "utf8");

  const writeAsStringAsync = async (uri, contents, options = {}) => {
    const target = pathOf(uri);
    await ensureParentAsync(target);
    return promises.writeFile(target, contents, options.encoding ?? "utf8");
  };

  const deleteAsync = (uri, options = {}) =>
    promises.rm(pathOf(uri), { recursive: true, force: options.idempotent });

  const readDirectoryAsync = (uri) => promises.readdir(pathOf(uri));

  class File {
    constructor(...parts) {
      this.uri = pathToFileUri(join(parts));
    }
    get name() {
      return pathOf(this).split("/").at(-1);
    }
    get exists() {
      return fs.existsSync(pathOf(this));
    }
    get size() {
      return fs.statSync(pathOf(this)).size;
    }
    create({ overwrite = false, intermediates = false } = {}) {
      if (intermediates) ensureParentSync(pathOf(this));
      fs.writeFileSync(pathOf(this), "", { flag: overwrite ? "w" : "wx" });
    }
    write(value) {
      const target = pathOf(this);
      ensureParentSync(target);
      fs.writeFileSync(target, value);
    }
    delete() {
      fs.rmSync(pathOf(this));
    }
    async bytes() {
      return promises.readFile(pathOf(this));
    }
    async arrayBuffer() {
      const bytes = await this.bytes();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    async base64() {
      return Buffer.from(await this.bytes()).toString("base64");
    }
    async text() {
      return promises.readFile(pathOf(this), "utf8");
    }
    move(destination) {
      const target = pathOf(destination);
      ensureParentSync(target);
      fs.renameSync(pathOf(this), target);
      this.uri = destination.uri;
    }
    copy(destination) {
      const target = pathOf(destination);
      ensureParentSync(target);
      fs.copyFileSync(pathOf(this), target);
    }
    static async downloadFileAsync(url, destination) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Download failed: ${response.status}`);
      const file = destination instanceof File ? destination : new File(destination);
      const target = pathOf(file);
      await ensureParentAsync(target);
      await promises.writeFile(target, new Uint8Array(await response.arrayBuffer()));
      return file;
    }
  }

  class Directory {
    constructor(...parts) {
      this.uri = pathToFileUri(join(parts));
    }
    get exists() {
      return fs.existsSync(pathOf(this));
    }
    create({ intermediates = false } = {}) {
      fs.mkdirSync(pathOf(this), { recursive: intermediates });
    }
    delete() {
      fs.rmSync(pathOf(this), { recursive: true });
    }
    list() {
      return fs
        .readdirSync(pathOf(this), { withFileTypes: true })
        .map((entry) =>
          entry.isDirectory() ? new Directory(this, entry.name) : new File(this, entry.name),
        );
    }
  }

  const stagingDirectory = `${paths.appCache}/paseo-gpui-staging`;

  function createDownloadResumable(url, uri, options = {}, onProgress) {
    const controller = new AbortController();
    const target = pathOf(uri);
    // Reserve the cache slot synchronously before awaiting fetch so concurrent downloads
    // picking unused filenames with `File.exists` never collide on the same target path.
    const reservedTarget = reserveExclusiveSync(target);
    // Stage in a private sibling directory with a short synthetic name so staging never
    // collides with user filenames or pushes a 255-byte filename past OS limits.
    const partPath = `${stagingDirectory}/${++nextDownloadPartId}-${Math.random().toString(36).slice(2, 8)}.part`;
    let downloaded = false;

    const cleanup = async () => {
      if (reservedTarget && !downloaded) {
        await promises.rm(target, { force: true }).catch(() => {});
      }
      await promises.rm(partPath, { force: true }).catch(() => {});
    };

    return {
      async downloadAsync() {
        try {
          const response = await fetch(url, {
            headers: options.headers,
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`Download failed: ${response.status}`);
          const bytes = new Uint8Array(await response.arrayBuffer());
          await ensureParentAsync(target);
          await ensureParentAsync(partPath);
          await promises.writeFile(partPath, bytes);
          try {
            await promises.rename(partPath, target);
          } catch (error) {
            if (error?.code !== "EXDEV") throw error;
            await promises.copyFile(partPath, target);
            await promises.rm(partPath, { force: true }).catch(() => {});
          }
          downloaded = true;
          onProgress?.({
            totalBytesWritten: bytes.length,
            totalBytesExpectedToWrite: bytes.length,
          });
          return {
            uri,
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
          };
        } catch (error) {
          await cleanup();
          throw error;
        }
      },
      async cancelAsync() {
        controller.abort();
        await cleanup();
      },
    };
  }

  return {
    cacheDirectory,
    documentDirectory,
    EncodingType,
    Paths,
    getInfoAsync,
    makeDirectoryAsync,
    copyAsync,
    moveAsync,
    readAsStringAsync,
    writeAsStringAsync,
    deleteAsync,
    readDirectoryAsync,
    File,
    Directory,
    createDownloadResumable,
  };
}
