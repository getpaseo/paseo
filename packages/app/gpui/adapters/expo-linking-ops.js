/**
 * Pure factory for GPUI's ExpoLinking native module shim so lifecycle races
 * (cold-start initial URL, warm `url` events, clearing before resolve, and
 * repeated startObserving calls) stay testable without module mocks.
 */
export function createDesktopLinking({ linking, NativeModule }) {
  class DesktopLinking extends NativeModule {
    initialURL = null;
    initialUrlCleared = false;
    receivedWarmUrl = false;
    subscription;

    constructor() {
      super();
      linking
        .getInitialURL()
        .then((url) => {
          if (this.initialUrlCleared || this.receivedWarmUrl) {
            return null;
          }
          this.initialURL = url ?? null;
          // expo-linking's useLinkingURL reads `event.url` from `onURLReceived`.
          if (url) {
            this.emit("onURLReceived", { url });
          }
          return url;
        })
        .catch((error) => console.error("[GPUI linking]", error));
    }

    getLinkingURL = () => this.initialURL;

    clearInitialURL() {
      this.initialUrlCleared = true;
      this.initialURL = null;
    }

    startObserving() {
      this.subscription?.remove();
      this.subscription = linking.addEventListener("url", (event) => {
        this.receivedWarmUrl = true;
        this.emit("onURLReceived", { url: event.url });
      });
    }

    stopObserving() {
      this.subscription?.remove();
      this.subscription = undefined;
    }
  }

  return new DesktopLinking();
}
