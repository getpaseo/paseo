const ELECTRON_ARG_PREFIXES = ["-psn_", "--class=", "--no-sandbox", "--remote-debugging-port="];
const ELECTRON_ARGS = new Set(["--allow-file-access-from-files"]);

export function getDesktopLaunchArgs(input: { argv: string[]; isDefaultApp: boolean }): string[] {
  return input.argv
    .slice(input.isDefaultApp ? 2 : 1)
    .filter(
      (arg) =>
        !ELECTRON_ARGS.has(arg) && !ELECTRON_ARG_PREFIXES.some((prefix) => arg.startsWith(prefix)),
    );
}
