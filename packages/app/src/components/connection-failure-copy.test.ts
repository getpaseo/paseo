import { describe, expect, it } from "vitest";
import { DaemonConnectionTestError } from "@/utils/test-daemon-connection";
import { buildConnectionFailureCopy, buildRelayFailureMessage } from "./connection-failure-copy";

const labels = {
  hostRequired: "host required",
  invalidPort: "invalid port",
  invalidConnection: "invalid connection",
  failedToConnect: (endpoint: string) => `Failed: ${endpoint}`,
  noAdditionalDetails: (detail: string) => `No details: ${detail}`,
  timedOut: "timeout",
  refused: "refused",
  hostNotFound: "DNS failure",
  hostUnreachable: "unreachable",
  tlsError: "TLS failure",
  unableToConnect: "connection failure",
};

function failure(message: string) {
  return buildConnectionFailureCopy({
    endpoint: "tcp://example.test:443?ssl=true",
    error: new DaemonConnectionTestError(message, {
      reason: "transport error",
      lastError: message,
    }),
    labels,
  });
}

describe("direct connection failure copy", () => {
  it.each([
    "paseo-qa-nonexistent.invalid",
    "ssl-paseo-qa.invalid",
    "tls-paseo-qa.invalid",
    "certificate-paseo-qa.invalid",
  ])(
    "identifies Android DNS failures for %s without treating the hostname as TLS evidence",
    (host) => {
      const message = `Unable to resolve host "${host}": No address associated with hostname`;
      expect(failure(message)).toEqual({
        title: "Failed: tcp://example.test:443?ssl=true",
        detail: labels.hostNotFound,
        raw: `transport error — ${message}`,
      });
    },
  );

  it("identifies Android certificate validation errors without calling them DNS failures", () => {
    const message =
      "java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.";
    expect(failure(message)).toEqual({
      title: "Failed: tcp://example.test:443?ssl=true",
      detail: labels.tlsError,
      raw: `transport error — ${message}`,
    });
  });

  it.each([
    ["certificate not found", labels.tlsError],
    ["SSL handshake failed", labels.tlsError],
    ["TLS handshake failed", labels.tlsError],
    ["getaddrinfo ENOTFOUND example.test", labels.hostNotFound],
    ["getaddrinfo ENOTFOUND ssl.example.test", labels.hostNotFound],
    ["Host not found", labels.hostNotFound],
    ["connect ECONNREFUSED", labels.refused],
    ["connection timed out", labels.timedOut],
    ["EHOSTUNREACH", labels.hostUnreachable],
    ["unexpected transport failure", labels.unableToConnect],
  ])("classifies %s", (message, expected) => {
    expect(failure(message).detail).toBe(expected);
  });
});

describe("relay connection failure message", () => {
  const relayLabels = {
    relayUnreachable: "relay unreachable",
    details: (detail: string) => `Details: ${detail}`,
    fallback: "unable to pair",
  };

  function relayFailure(message: string) {
    return buildRelayFailureMessage(
      new DaemonConnectionTestError(message, { reason: message, lastError: message }),
      relayLabels,
    );
  }

  it.each([
    "The operation couldn’t be completed. (OSStatus error -9806.)",
    "The operation couldn’t be completed. (kCFErrorDomainCFNetwork error 2.)",
    "The operation couldn’t be completed. Connection refused",
    'Unable to resolve host "relay.example.test": No address associated with hostname',
    "Transport closed (code 1006)",
    "Transport error",
  ])("says the relay cannot be reached for %s, and keeps the detail", (message) => {
    expect(relayFailure(message)).toBe(`relay unreachable\nDetails: ${message}`);
  });

  it.each([
    "Connection timed out",
    "The operation couldn’t be completed. (OSStatus error -9814.)",
    "certificate has expired",
    "Relay route not found",
    "RouteNotFound",
    "daemon offered only legacy endpoint security",
    "Connection closed during handshake: 1008 Replaced by new connection",
    "Transport closed (code 1008)",
  ])("does not blame the network for %s", (message) => {
    expect(relayFailure(message)).toBe(message);
  });

  it("leaves errors from before connecting alone, and falls back without a message", () => {
    expect(buildRelayFailureMessage(new Error("Connection refused"), relayLabels)).toBe(
      "Connection refused",
    );
    expect(buildRelayFailureMessage(new Error("  "), relayLabels)).toBe("unable to pair");
    expect(buildRelayFailureMessage("boom", relayLabels)).toBe("unable to pair");
  });
});
