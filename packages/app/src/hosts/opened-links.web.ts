/**
 * Calls `open` with the address the page was loaded with, then with every address it is sent to.
 *
 * A browser hands the app a link in the page's address. expo-linking's web `url` event instead
 * repeats that address on every window `message`, which extensions and frames send at any time.
 */
export function onLinkOpened(open: (url: string) => void): () => void {
  let opened: string | null = null;
  // A fragment navigation can remount the app before its `hashchange` fires, so the new listener
  // has already read the address that event is about.
  const openAddress = () => {
    if (window.location.href === opened) return;
    opened = window.location.href;
    open(opened);
  };
  openAddress();
  window.addEventListener("hashchange", openAddress);
  return () => window.removeEventListener("hashchange", openAddress);
}
