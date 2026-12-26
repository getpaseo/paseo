// The package ships JSX in .js files, which the dependency optimizer cannot parse. This keeps the
// last written string so a test can read back what a surface copied.
let clipboard = "";

export async function setStringAsync(text: string): Promise<boolean> {
  clipboard = text;
  return true;
}
export async function getStringAsync(): Promise<string> {
  return clipboard;
}
export async function hasStringAsync(): Promise<boolean> {
  return clipboard.length > 0;
}
