export type { ConnectionRole, RelaySessionAttachment } from "./types.js";

export {
  generateKeyPair,
  exportPublicKey,
  importPublicKey,
  deriveSharedKey,
  encrypt,
  decrypt,
} from "./crypto.js";

export {
  base64EncryptedWireByteLength,
  createClientChannel,
  createDaemonChannel,
  EncryptedChannel,
  maxBase64EncryptedPlaintextByteLength,
} from "./encrypted-channel.js";
export { maxSecuredPlaintextByteLength } from "./secure-channel.js";
export type { Transport, EncryptedChannelEvents } from "./encrypted-channel.js";
export {
  deriveRelayRouteId,
  formatRelayPreimageAuthHeader,
  generateRelayRouteSecret,
  isPreimageRouteId,
  isReservedRelayRouteId,
  parseAndVerifyRelayPreimageAuth,
} from "./route-auth.js";
export type {
  RelayRouteAuthErrorReason,
  RelayRouteAuthResult,
  RelayRouteAuthTier,
} from "./route-auth.js";
