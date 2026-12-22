/** A leading `NAME=value` entry of a sign-in command sets the environment rather than running. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const PLAIN_POSIX = /^[A-Za-z0-9_./:=@%+-]+$/;
const PLAIN_CMD = /^[A-Za-z0-9_.\\/:=@+-]+$/;

interface SignInCommandParts {
  env: [name: string, value: string][];
  argv: string[];
}

function splitEnvironment(command: readonly string[]): SignInCommandParts {
  const env: SignInCommandParts["env"] = [];
  for (const entry of command) {
    const assignment = ASSIGNMENT.exec(entry);
    if (!assignment) break;
    env.push([assignment[1], assignment[2]]);
  }
  return { env, argv: command.slice(env.length) };
}

function quotePosix(value: string): string {
  return PLAIN_POSIX.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatPosix({ env, argv }: SignInCommandParts): string {
  return [...env.map(([name, value]) => `${name}=${quotePosix(value)}`), ...argv.map(quotePosix)]
    .join(" ")
    .trim();
}

function quoteCmd(value: string): string {
  // A backslash before the closing quote would escape it for the program that parses the line.
  return PLAIN_CMD.test(value) ? value : `"${value.replace(/(\\+)$/, "$1$1")}"`;
}

/** cmd.exe has no way to quote these inside a typed line. */
function fitsCmd(value: string): boolean {
  return !/["%\r\n]/.test(value);
}

function formatCmd({ env, argv }: SignInCommandParts): string {
  const assignments = env.map(([name, value]) => `set "${name}=${value}" && `).join("");
  return `${assignments}${argv.map(quoteCmd).join(" ")}`;
}

/**
 * The line a user pastes into the host's default terminal to run `command`, or undefined when that
 * shell cannot express it.
 */
export function formatSignInCommand(
  command: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const parts = splitEnvironment(command);
  if (platform !== "win32") return formatPosix(parts);
  return command.every(fitsCmd) ? formatCmd(parts) : undefined;
}
