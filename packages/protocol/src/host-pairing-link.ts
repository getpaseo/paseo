/** Standard base64 of exactly 32 bytes, in the one spelling an encoder produces. */
export const SIGNING_KEY_B64_PATTERN = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

/** What a connection link carries to pair two daemons, whichever transport it names. */
export interface HostPairingLink {
  /** The listener's pairing token. A secret. */
  pair?: string;
  /** The Ed25519 key the listener must prove it holds before the dialer signs anything. */
  signingKeyB64?: string;
}

/**
 * Keeps only the pairing fields that are present. Throws on an unusable one: a link that lost its
 * key pin would dial without checking who answers.
 */
export function parseHostPairingLink(input: {
  pair?: unknown;
  signingKeyB64?: unknown;
}): HostPairingLink {
  const { pair, signingKeyB64 } = input;
  if (pair !== undefined && (typeof pair !== "string" || pair.length === 0)) {
    throw new Error("Invalid host pairing token");
  }
  if (
    signingKeyB64 !== undefined &&
    (typeof signingKeyB64 !== "string" || !SIGNING_KEY_B64_PATTERN.test(signingKeyB64))
  ) {
    throw new Error("Invalid host signing key");
  }
  return {
    ...(pair === undefined ? {} : { pair }),
    ...(signingKeyB64 === undefined ? {} : { signingKeyB64 }),
  };
}

export const HOST_PAIRING_PARAMS = { pair: "pair", signingKey: "signingKey" } as const;

export function readHostPairingParams(searchParams: URLSearchParams): HostPairingLink {
  return parseHostPairingLink({
    pair: readSingleParam(searchParams, HOST_PAIRING_PARAMS.pair),
    signingKeyB64: readSingleParam(searchParams, HOST_PAIRING_PARAMS.signingKey),
  });
}

export function writeHostPairingParams(searchParams: URLSearchParams, link: HostPairingLink): void {
  if (link.pair) searchParams.set(HOST_PAIRING_PARAMS.pair, link.pair);
  if (link.signingKeyB64) searchParams.set(HOST_PAIRING_PARAMS.signingKey, link.signingKeyB64);
}

function readSingleParam(searchParams: URLSearchParams, name: string): string | undefined {
  const values = searchParams.getAll(name);
  if (values.length > 1) throw new Error(`Connection link has duplicate ${name} parameters`);
  return values[0];
}
