// Electron IPC promises cannot be canceled once dispatched. Stop waiting so the
// settings UI can show an unavailable state and offer a fresh read.
export const DESKTOP_READ_DEADLINE_MS = 8_000;

export async function withDesktopReadDeadline<T>(read: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Desktop request timed out")),
          DESKTOP_READ_DEADLINE_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
