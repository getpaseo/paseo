// Reserved device names Windows refuses as file or directory names, with or without an extension.
const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

/**
 * Whether `name` can be a checkout folder on a host running `platform`.
 *
 * Cloning a remote URL checks out into the remote's last path segment, so the name comes from the
 * forge, not from the user. Accept what forges mint — GitLab, Gitea and friends allow `+`, `~` and
 * non-ASCII where GitHub does not — and reject only what the host's filesystem refuses.
 */
export function isValidCheckoutDirectoryName(
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (name === "" || name === "." || name === "..") return false;
  // Path separators cannot appear in a name, and control characters break paths everywhere.
  if (/[/\\\p{Cc}]/u.test(name)) return false;
  if (platform !== "win32") return true;
  // Windows forbids these characters and silently strips trailing dots and spaces.
  if (/[<>:"|?*]/u.test(name) || /[. ]$/u.test(name)) return false;
  return !WINDOWS_RESERVED_NAMES.test(name);
}
