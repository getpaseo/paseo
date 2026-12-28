import { getDesktopHost } from "@/desktop/host";
export { copyAuthenticationValue } from "./actions.web";

export async function openAuthenticationUrl(url: string): Promise<void> {
  const openUrl = getDesktopHost()?.opener?.openUrl;
  if (!openUrl) throw new Error("Desktop browser opener is unavailable");
  await openUrl(url);
}
