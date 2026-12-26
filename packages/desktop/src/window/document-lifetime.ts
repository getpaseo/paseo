export interface DocumentLifetimeWebContents {
  on(
    event: "did-start-navigation",
    listener: (event: unknown, url: string, isSameDocument: boolean, isMainFrame: boolean) => void,
  ): unknown;
  on(event: "render-process-gone", listener: (event: unknown, details: unknown) => void): unknown;
  once(event: "destroyed", listener: () => void): unknown;
}

/**
 * Invokes `onEnd` whenever the current top-level document ends (main-frame navigation or reload,
 * renderer exit, or webContents destruction). Same-document and subframe navigations are ignored.
 */
export function onWebContentsDocumentEnd(
  contents: DocumentLifetimeWebContents,
  onEnd: () => void,
): void {
  contents.on("did-start-navigation", (_event, _url, isSameDocument, isMainFrame) => {
    if (isMainFrame && !isSameDocument) {
      onEnd();
    }
  });
  contents.on("render-process-gone", onEnd);
  contents.once("destroyed", onEnd);
}
