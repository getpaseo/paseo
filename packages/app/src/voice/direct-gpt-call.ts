export interface DirectGptCall {
  close(): void;
  setMuted(muted: boolean): void;
  interrupt(): void;
  connect(exchange: (offer: string) => Promise<string | undefined>): Promise<void>;
}

// Metro resolves the native implementation on iOS and Android.
export const createDirectGptCall:
  | ((onDisconnect: () => void, onTranscript: (payload: string) => void) => DirectGptCall)
  | undefined = undefined;
