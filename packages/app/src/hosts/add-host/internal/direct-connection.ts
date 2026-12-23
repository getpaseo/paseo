import {
  buildDirectConnectionUri,
  defaultPortForDirectScheme,
  isPairingLink,
  parseDirectConnectionAddress,
  parseDirectConnectionPaste,
  resolveDirectHostDraft,
  resolveDirectSchemeTls,
  type DirectConnectionHostLabels,
} from "@/components/direct-connection-host";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import {
  connectionLinkTarget,
  leavesTarget,
  targetAfterEdit,
} from "@/components/pair-link-credentials";
import {
  directEndpoint,
  parseConnectionUri,
  parseRelayConnectionUri,
  readDirectInviteLink,
  serializeConnectionUri,
} from "@/utils/daemon-endpoints";
import type { HostProfile } from "@/types/host-connection";
import type { TFunction } from "i18next";

/**
 * What the Direct connection step holds. The mode is the input: a hidden mode keeps no values,
 * so Connect can only read what the user sees.
 */
export type DirectConnectionInput = DirectConnectionForm | DirectConnectionUri;

export type DirectConnectionMode = DirectConnectionInput["mode"];

export interface DirectConnectionForm {
  mode: "form";
  host: string;
  port: string;
  useTls: boolean;
  password: string;
}

export interface DirectConnectionUri {
  mode: "uri";
  uri: string;
  /** What the last complete URI connects to; see `connectionLinkTarget`. */
  target: string | null;
  /** The password a host asked for after Connect. Null until a host rejects the connection. */
  prompt: { password: string } | null;
}

export type ResolvedDirectConnection =
  | {
      kind: "direct";
      uri: string;
      endpoint: string;
      useTls: boolean;
      password?: string;
      /** Redeemed on connect. Absent when the connection carries none. */
      invite?: string;
    }
  | { kind: "relay"; link: string; password?: string };

export interface DirectConnectionLabels extends DirectConnectionHostLabels {
  emptyInvite: string;
}

const DEFAULT_PORT = "6767";

export function openDirectConnection(): DirectConnectionForm {
  return { mode: "form", host: "", port: DEFAULT_PORT, useTls: false, password: "" };
}

function openUri(uri: string): DirectConnectionUri {
  return { mode: "uri", uri, target: connectionLinkTarget(uri), prompt: null };
}

/**
 * Whether an edit pointed the URI somewhere else: another host, TLS setting or invitation. Nothing
 * typed or said about the previous link applies to the new one.
 */
export function changesTarget(
  previous: DirectConnectionInput,
  next: DirectConnectionInput,
): boolean {
  if (previous.mode !== "uri" || next.mode !== "uri") return false;
  return leavesTarget(previous.target, next.target);
}

function isUriOnlyConnection(input: string): boolean {
  return isPairingLink(input) || readDirectInviteLink(input).status !== "none";
}

/** Converts the input to the other mode. A pairing or invited link stays a URI; see `canSwitchToForm`. */
export function switchMode(
  input: DirectConnectionInput,
  mode: DirectConnectionMode,
): DirectConnectionInput {
  if (input.mode === mode) return input;
  if (input.mode === "form") return openUri(formToUri(input));
  if (!canSwitchToForm(input)) return input;
  return uriToForm(input.uri);
}

export function canSwitchToForm(input: DirectConnectionInput): boolean {
  return input.mode === "form" || !isUriOnlyConnection(input.uri);
}

/**
 * Commits a manually typed `host:port`, URI, or pairing link sitting in Host into the form's
 * structured fields (or URI mode for pairing links) once the user leaves Host or submits.
 */
export function commitHost(input: DirectConnectionInput): DirectConnectionInput {
  if (input.mode !== "form") return input;
  return pasteDirectConnection(input, input.host) ?? input;
}

function commitDirectFormHost(input: DirectConnectionForm): DirectConnectionForm {
  const committed = pasteDirectConnection(input, input.host);
  return committed && committed.mode === "form" ? committed : input;
}

export function editForm(
  input: DirectConnectionInput,
  fields: Partial<Omit<DirectConnectionForm, "mode" | "host">>,
): DirectConnectionInput {
  if (input.mode !== "form") return input;
  return { ...commitDirectFormHost(input), ...fields };
}

/**
 * Parses a pasted host:port, URI, or pairing link into the next Direct connection state.
 * Returns `null` when the text should stay a literal edit in the active field.
 */
export function pasteDirectConnection(
  input: DirectConnectionInput,
  text: string,
): DirectConnectionInput | null {
  if (input.mode !== "form") return null;
  if (isUriOnlyConnection(text)) return openUri(text.trim());
  const parsed = parseDirectConnectionPaste(text);
  if (!parsed) return null;
  return {
    ...input,
    host: parsed.host,
    ...(parsed.port !== undefined ? { port: parsed.port } : {}),
    ...(parsed.useTls !== undefined ? { useTls: parsed.useTls } : {}),
    ...(parsed.password !== undefined ? { password: parsed.password } : {}),
  };
}

export interface TextSelection {
  start: number;
  end: number;
}

export interface DirectFieldEditOptions {
  allowSmartPaste?: boolean;
  /** The input's selection range immediately before this text change, when known. */
  selection?: TextSelection | null;
}

/**
 * Updates Host in Form mode. Multi-character pastes that look like a host:port, URI, or pairing
 * link populate the form (or switch to URI mode for pairing links) without fighting normal typing.
 */
export function editHost(
  input: DirectConnectionInput,
  text: string,
  options?: DirectFieldEditOptions,
): DirectConnectionInput {
  if (input.mode !== "form") return input;
  if (
    options?.allowSmartPaste !== false &&
    isWholeFieldPasteChange(input.host, text, options?.selection)
  ) {
    const pasted = pasteDirectConnection(input, text);
    if (pasted) return pasted;
  }
  return { ...input, host: text };
}

/** Updates Port in Form mode, smart-filling when a full host:port or URI is pasted into Port. */
export function editPort(
  input: DirectConnectionInput,
  text: string,
  options?: DirectFieldEditOptions,
): DirectConnectionInput {
  if (input.mode !== "form") return input;
  if (
    options?.allowSmartPaste !== false &&
    isWholeFieldPasteChange(input.port, text, options?.selection)
  ) {
    const pasted = pasteDirectConnection(input, text);
    if (pasted) return pasted;
  }
  return { ...commitDirectFormHost(input), port: text };
}

/**
 * Changing the URI's target drops the password typed for the previous one. An incomplete URI keeps
 * the last target.
 */
export function editUri(input: DirectConnectionInput, text: string): DirectConnectionInput {
  if (input.mode !== "uri") return input;
  const target = targetAfterEdit(input.target, text);
  const next: DirectConnectionUri = { ...input, uri: text, target };
  return changesTarget(input, next) ? { ...next, prompt: null } : next;
}

export function promptForPassword(input: DirectConnectionInput): DirectConnectionInput {
  if (input.mode !== "uri" || input.prompt) return input;
  return { ...input, prompt: { password: "" } };
}

export function editPromptPassword(
  input: DirectConnectionInput,
  password: string,
): DirectConnectionInput {
  if (input.mode !== "uri" || !input.prompt) return input;
  return { ...input, prompt: { ...input.prompt, password } };
}

/** What Connect dials. Throws the validation error to show when the input cannot connect. */
export function resolveConnection(
  input: DirectConnectionInput,
  labels: DirectConnectionLabels,
): ResolvedDirectConnection {
  const effective = commitHost(input);
  if (effective.mode === "form") {
    return resolveTcpUri(buildDirectConnectionUri(effective, labels), labels);
  }
  const uri = effective.uri.trim();
  const promptPassword = effective.prompt?.password || undefined;
  if (isPairingLink(uri)) {
    return { kind: "relay", link: uri, ...(promptPassword ? { password: promptPassword } : {}) };
  }
  return resolveTcpUri(uri, labels, promptPassword);
}

function resolveTcpUri(
  uri: string,
  labels: DirectConnectionLabels,
  passwordOverride?: string,
): ResolvedDirectConnection {
  // An empty invite parses as none, which would connect to an open host without enrolling this device.
  const link = readDirectInviteLink(uri);
  if (link.status === "invalid" && link.reason === "empty") {
    throw new Error(labels.emptyInvite);
  }
  const parsed = parseConnectionUri(uri);
  const password = passwordOverride ?? parsed.password;
  return {
    kind: "direct",
    uri: serializeConnectionUri(parsed),
    endpoint: directEndpoint(parsed),
    useTls: parsed.useTls,
    ...(password ? { password } : {}),
    ...(link.status === "valid" ? { invite: link.invite } : {}),
  };
}

function hasAddressDelimiter(text: string): boolean {
  return isUriOnlyConnection(text) || /[:[\]/]/.test(text);
}

function matchesSelectionEdit(previous: string, next: string, selection: TextSelection): boolean {
  const start = Math.min(selection.start, selection.end);
  const end = Math.max(selection.start, selection.end);
  const prefix = previous.slice(0, start);
  const suffix = previous.slice(end);
  return (
    next.length >= prefix.length + suffix.length && next.startsWith(prefix) && next.endsWith(suffix)
  );
}

function isWholeFieldPasteChange(
  previous: string,
  next: string,
  selection?: TextSelection | null,
): boolean {
  if (next === previous) return false;
  if (previous.length === 0) return next.length >= 2 && hasAddressDelimiter(next);

  if (selection) {
    const start = Math.min(selection.start, selection.end);
    const end = Math.max(selection.start, selection.end);
    if (start === 0 && end === previous.length) {
      return next.length >= 2 && hasAddressDelimiter(next);
    }
    if (matchesSelectionEdit(previous, next, selection)) {
      return false;
    }
  }

  let prefix = 0;
  const minLength = Math.min(previous.length, next.length);
  while (prefix < minLength && previous[prefix] === next[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLength - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const inserted = next.slice(prefix, next.length - suffix);
  if (inserted.length < 2) return false;
  if (prefix > 0 && suffix > 0) return false;
  return isUriOnlyConnection(next) || /[:[\]/]/.test(inserted);
}

// Built as text, not through the strict serializer, so an invalid port carries over and Connect
// reports it instead of the switch failing.
function formToUri(input: DirectConnectionForm): string {
  const committed = commitHost(input);
  if (committed.mode === "uri") return committed.uri;
  const resolved = resolveDirectHostDraft(committed);
  if (!resolved.host) return "";
  const host = resolved.isIpv6 ? `[${resolved.host}]` : resolved.host;
  const query = new URLSearchParams();
  if (resolved.useTls) query.set("ssl", "true");
  if (resolved.password) query.set("password", resolved.password);
  const search = query.toString();
  return `tcp://${host}:${resolved.port}${search ? `?${search}` : ""}`;
}

function uriToForm(uri: string): DirectConnectionForm {
  const address = parseDirectConnectionAddress(uri);
  if (!address.host) return openDirectConnection();
  const port =
    (address.port && address.port.length > 0 ? address.port : null) ??
    defaultPortForDirectScheme(address.scheme) ??
    DEFAULT_PORT;
  return {
    mode: "form",
    host: address.host,
    port,
    useTls: resolveDirectSchemeTls(address.scheme, address.sslParam) ?? false,
    password: address.password ?? "",
  };
}

/**
 * What to call the host a link points to. A direct address is itself. A pairing link only carries a
 * server id, so it takes the saved host's name, or null when there is none.
 */
export function resolveFriendlyHostName(
  uri: string,
  hosts: readonly Pick<HostProfile, "serverId" | "label">[],
): string | null {
  const address = uriHostLabel(uri);
  if (!address || !isPairingLink(uri.trim())) return address;
  const host = hosts.find((candidate) => candidate.serverId === address);
  return host && host.label !== host.serverId ? host.label : null;
}

/** The name to show for the host a link points at: "this host" while it has none. */
export function linkHostName(
  uri: string,
  hosts: readonly Pick<HostProfile, "serverId" | "label">[],
  t: TFunction,
): string {
  return resolveFriendlyHostName(uri, hosts) ?? t("pairing.unknownHost");
}

/** What to call a saved host a flow is restricted to. */
export function savedHostName(
  serverId: string,
  hosts: readonly Pick<HostProfile, "serverId" | "label">[],
): string {
  return hosts.find((host) => host.serverId === serverId)?.label.trim() || serverId;
}

/** Why a flow restricted to `expectedServerId` turned down a link to the host `serverId`. */
export function describeWrongHostLink(input: {
  serverId: string | null;
  expectedServerId: string;
  hosts: readonly Pick<HostProfile, "serverId" | "label">[];
  t: TFunction;
}): string {
  const { serverId, expectedServerId, hosts, t } = input;
  const otherLabel = serverId
    ? hosts.find((host) => host.serverId === serverId)?.label.trim()
    : undefined;
  const other = otherLabel || t("pairing.link.errors.anotherHost");
  const host = savedHostName(expectedServerId, hosts);
  return t("pairing.link.errors.wrongHost", { other, host });
}

export function uriHostLabel(uri: string): string | null {
  const trimmed = uri.trim();
  if (isPairingLink(trimmed)) {
    try {
      return trimmed.includes("#offer=")
        ? (parseConnectionOfferFromUrl(trimmed)?.serverId ?? null)
        : parseRelayConnectionUri(trimmed).offer.serverId;
    } catch {
      return null;
    }
  }
  const address = parseDirectConnectionAddress(trimmed);
  if (!address.host || !address.port) return null;
  return directEndpoint({ ...address, port: address.port });
}
