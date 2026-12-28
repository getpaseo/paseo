import { isWeb } from "@/constants/platform";
export async function openAuthenticationUrl(url: string): Promise<void> {
  if (!isWeb) return;
  const opened = window.open(url, "_blank");
  if (!opened) throw new Error("Browser did not confirm opening the link");
  opened.opener = null;
}
export async function copyAuthenticationValue(value: string): Promise<boolean> {
  if (!isWeb) return false;
  await navigator.clipboard.writeText(value);
  return true;
}
