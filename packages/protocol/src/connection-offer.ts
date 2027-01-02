import { z } from "zod";
import { RELAY_ROUTE_ID_PATTERN } from "./connection-offer-wire.js";
import { SIGNING_KEY_B64_PATTERN } from "./host-pairing-link.js";
export {
  buildConnectionOffer,
  decodeOfferFragmentPayload,
  encodeConnectionOffer,
  isRelayPreimageRouteId,
  isReservedRelayRouteId,
  parseConnectionOffer,
  parseConnectionOfferFromUrl,
  RELAY_ROUTE_ID_PATTERN,
  type ConnectionOffer,
  type ConnectionOfferV2,
  type ConnectionOfferV3,
} from "./connection-offer-wire.js";

/**
 * Relay-only pairing offer (v2).
 *
 * `serverId` is a stable daemon identifier scoped to `PASEO_HOME`, and is also
 * used as the relay session identifier.
 */
export const ConnectionOfferV2Schema = z.object({
  v: z.literal(2),
  serverId: z.string().min(1),
  daemonPublicKeyB64: z.string().min(1),
  relay: z.object({
    endpoint: z.string().min(1),
    useTls: z.boolean().optional(),
  }),
  // COMPAT(relayProtectedSecurity): added in v0.13.0. Present when the daemon requires
  // protected endpoint security; clients pin it before their first handshake.
  minimumSecurityMode: z.literal("protected").optional(),
  invite: z.string().min(1).optional(),
  pair: z.string().min(1).optional(),
  signingKeyB64: z.string().regex(SIGNING_KEY_B64_PATTERN).optional(),
});

/**
 * Relay-only pairing offer (v3) carrying a rotatable self-proving `rt-*` route.
 */
export const ConnectionOfferV3Schema = z.object({
  v: z.literal(3),
  serverId: z.string().min(1),
  daemonPublicKeyB64: z.string().min(1),
  relay: z.object({
    endpoint: z.string().min(1),
    useTls: z.boolean().optional(),
    routeId: z.string().regex(RELAY_ROUTE_ID_PATTERN),
  }),
  minimumSecurityMode: z.literal("protected").optional(),
  invite: z.string().min(1).optional(),
  pair: z.string().min(1).optional(),
  signingKeyB64: z.string().regex(SIGNING_KEY_B64_PATTERN).optional(),
});

export const ConnectionOfferSchema = z.discriminatedUnion("v", [
  ConnectionOfferV2Schema,
  ConnectionOfferV3Schema,
]);
