// COMPAT(frameCodecs): added in v0.20.0, remove alias after 2027-06-05 once callers import @getpaseo/protocol/frame-transport.
export {
  FrameTransport as ChunkedTransport,
  FrameTransportCapacityError as ChunkedTransportCapacityError,
  FrameTransportProtocolError as ChunkedTransportProtocolError,
} from "./frame-transport.js";
