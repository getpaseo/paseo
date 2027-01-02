// Bundled into the terminal WebView as well as the app: keep this module dependency-free.
const DANGEROUS_NON_WINDOWS_PATH_CHARS = /[`$|&>~#!^*;<]/g;

function escapeNonWindowsPath(path: string): string {
  const stripped = path.replace(DANGEROUS_NON_WINDOWS_PATH_CHARS, "");
  // Inside POSIX single quotes a backslash is literal, so an apostrophe can
  // only be written as '\'' (close quote, escaped quote, reopen quote).
  return `'${stripped.replace(/'/g, "'\\''")}'`;
}

function escapeWindowsPath(path: string): string {
  if (!path.includes(" ")) {
    return path;
  }
  return `"${path}"`;
}

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/** Quotes a path for the shell of the machine it belongs to, identified by the path's shape. */
export function prepareTerminalPath(path: string): string {
  if (WINDOWS_PATH.test(path)) {
    return escapeWindowsPath(path);
  }
  return escapeNonWindowsPath(path);
}

export function prepareDroppedPathsForTerminal(paths: readonly string[]): string {
  return paths.map(prepareTerminalPath).join(" ");
}
