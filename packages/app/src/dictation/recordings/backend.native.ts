import * as FileSystem from "expo-file-system/legacy";
import { parseDictationRecording, parseDictationSegments, parseStoredJson } from "./schema";
import type { DictationRecording, DictationRecordingBackend } from "./types";

const METADATA_SUFFIX = ".meta.json";
const AUDIO_SUFFIX = ".audio.json";
// Files are written under this suffix and moved into place, so a crash mid-write
// never leaves a truncated file under the real name.
const PARTIAL_SUFFIX = ".partial";

// Documents, not cache: the OS may purge the cache, and these exist to survive failures.
function recordingsDirectory(): string {
  const root = FileSystem.documentDirectory;
  if (!root) {
    throw new Error("Document storage is unavailable.");
  }
  return `${root}dictation-recordings/`;
}

async function ensureDirectory(): Promise<string> {
  const directory = recordingsDirectory();
  const info = await FileSystem.getInfoAsync(directory);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  }
  return directory;
}

async function exists(path: string): Promise<boolean> {
  return (await FileSystem.getInfoAsync(path)).exists;
}

async function writeFileInPlace(path: string, contents: string): Promise<void> {
  const partial = `${path}${PARTIAL_SUFFIX}`;
  await FileSystem.writeAsStringAsync(partial, contents);
  await FileSystem.deleteAsync(path, { idempotent: true });
  await FileSystem.moveAsync({ from: partial, to: path });
}

async function readRecording(path: string): Promise<DictationRecording | null> {
  if (!(await exists(path))) {
    return null;
  }
  return parseDictationRecording(parseStoredJson(await FileSystem.readAsStringAsync(path)));
}

function idOf(name: string, suffix: string): string | null {
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
}

async function removeRecording(id: string): Promise<void> {
  const directory = await ensureDirectory();
  await Promise.all(
    [METADATA_SUFFIX, AUDIO_SUFFIX].flatMap((suffix) => [
      FileSystem.deleteAsync(`${directory}${id}${suffix}`, { idempotent: true }),
      FileSystem.deleteAsync(`${directory}${id}${suffix}${PARTIAL_SUFFIX}`, { idempotent: true }),
    ]),
  );
}

export function createDictationRecordingBackend(): DictationRecordingBackend {
  return {
    async listMetadata() {
      const directory = await ensureDirectory();
      const names = await FileSystem.readDirectoryAsync(directory);
      const recordings = await Promise.all(
        names
          .filter((name) => name.endsWith(METADATA_SUFFIX))
          .map((name) => readRecording(`${directory}${name}`)),
      );
      return recordings.filter((recording): recording is DictationRecording => !!recording);
    },
    async writeRecording(recording, segments) {
      const directory = await ensureDirectory();
      const audioPath = `${directory}${recording.id}${AUDIO_SUFFIX}`;
      // Audio first, so metadata never lists a recording that can't be retried.
      await writeFileInPlace(audioPath, JSON.stringify(segments));
      let committed = false;
      try {
        await writeFileInPlace(
          `${directory}${recording.id}${METADATA_SUFFIX}`,
          JSON.stringify(recording),
        );
        committed = true;
      } finally {
        if (!committed) {
          await FileSystem.deleteAsync(audioPath, { idempotent: true });
        }
      }
    },
    // The store runs one operation at a time, so nothing removes the file between
    // this read and the write.
    async updateMetadata(id, update) {
      const path = `${await ensureDirectory()}${id}${METADATA_SUFFIX}`;
      const current = await readRecording(path);
      if (!current) {
        return false;
      }
      await writeFileInPlace(path, JSON.stringify(update(current)));
      return true;
    },
    async readSegments(id) {
      const path = `${await ensureDirectory()}${id}${AUDIO_SUFFIX}`;
      if (!(await exists(path))) {
        return null;
      }
      return parseDictationSegments(parseStoredJson(await FileSystem.readAsStringAsync(path)));
    },
    remove: removeRecording,
    async removeUnfinished() {
      const directory = await ensureDirectory();
      const names = new Set(await FileSystem.readDirectoryAsync(directory));
      // An update interrupted between removing the old metadata and moving the new
      // one into place leaves only the partial file: finish the move.
      for (const name of names) {
        const id = idOf(name, `${METADATA_SUFFIX}${PARTIAL_SUFFIX}`);
        if (!id || names.has(`${id}${METADATA_SUFFIX}`)) continue;
        if (await readRecording(`${directory}${name}`)) {
          await FileSystem.moveAsync({
            from: `${directory}${name}`,
            to: `${directory}${id}${METADATA_SUFFIX}`,
          });
          names.delete(name);
          names.add(`${id}${METADATA_SUFFIX}`);
        }
      }
      const ids = new Set<string>();
      for (const name of names) {
        const id =
          idOf(name, METADATA_SUFFIX) ??
          idOf(name, AUDIO_SUFFIX) ??
          idOf(name, `${METADATA_SUFFIX}${PARTIAL_SUFFIX}`) ??
          idOf(name, `${AUDIO_SUFFIX}${PARTIAL_SUFFIX}`);
        if (id) ids.add(id);
      }
      for (const id of ids) {
        const complete =
          names.has(`${id}${AUDIO_SUFFIX}`) &&
          (await readRecording(`${directory}${id}${METADATA_SUFFIX}`)) !== null;
        if (complete) {
          await Promise.all(
            [METADATA_SUFFIX, AUDIO_SUFFIX].map((suffix) =>
              FileSystem.deleteAsync(`${directory}${id}${suffix}${PARTIAL_SUFFIX}`, {
                idempotent: true,
              }),
            ),
          );
        } else {
          await removeRecording(id);
        }
      }
    },
  };
}
