// Where each machine stands and how the cables run between them: devices in front, servers behind,
// one bundle of cables along the street that separates the two.

import type { AGENT_ICONS } from "~/components/agent-icons";
import type { MachineKind } from "./drawings";
import { groundAt, type Point, project, roundedPath } from "./isometry";

export interface Machine {
  kind: MachineKind;
  name: string;
  at: Point;
  /** The top left corner of its name in the picture. */
  label: Point;
  agents: ReadonlyArray<{ agent: keyof typeof AGENT_ICONS; task: string }>;
}

export interface Street {
  width: number;
  height: number;
  /** The size of a drawn machine. */
  scale: number;
  /** From a server's ground point to the nearest cable lane, and between two lanes. */
  setback: number;
  lane: number;
  devices: readonly Machine[];
  servers: readonly Machine[];
}

const LAPTOP_AGENTS = [{ agent: "claude-code", task: "Paseo homepage" }] as const;
const DEVBOX_AGENTS = [
  { agent: "codex", task: "Fix relay handshake race" },
  { agent: "claude-code", task: "Speed up the test suite" },
] as const;
const MAC_MINI_AGENTS = [
  { agent: "opencode", task: "Fix menu bar icon" },
  { agent: "codex", task: "Run the iOS tests" },
] as const;
const WORKSTATION_AGENTS = [{ agent: "pi", task: "Update Docker setup docs" }] as const;

export const WIDE_STREET: Street = {
  width: 1048,
  height: 590,
  scale: 1.08,
  setback: 100,
  lane: 9,
  devices: [
    {
      kind: "laptop",
      name: "MacBook Pro",
      at: [150, 330],
      label: [72, 404],
      agents: LAPTOP_AGENTS,
    },
    { kind: "phone", name: "iPhone", at: [298, 415.5], label: [276, 460], agents: [] },
  ],
  servers: [
    {
      kind: "server",
      name: "devbox",
      at: [536, 262],
      label: [494, 44],
      agents: DEVBOX_AGENTS,
    },
    {
      kind: "mini",
      name: "mac-mini",
      at: [712, 363.6],
      label: [648, 220],
      agents: MAC_MINI_AGENTS,
    },
    {
      kind: "tower",
      name: "workstation",
      at: [888, 465.2],
      label: [830, 262],
      agents: WORKSTATION_AGENTS,
    },
  ],
};

/** The same street for a narrow screen, closer together and with the names alone. */
export const NARROW_STREET: Street = {
  width: 360,
  height: 300,
  scale: 0.5,
  setback: 46,
  lane: 5,
  devices: [
    { kind: "laptop", name: "MacBook Pro", at: [54, 180], label: [16, 218], agents: [] },
    { kind: "phone", name: "iPhone", at: [118, 217], label: [104, 242], agents: [] },
  ],
  servers: [
    { kind: "server", name: "devbox", at: [166, 112], label: [143, 26], agents: [] },
    { kind: "mini", name: "mac-mini", at: [242, 155.9], label: [212, 104], agents: [] },
    { kind: "tower", name: "workstation", at: [318, 199.8], label: [278, 118], agents: [] },
  ],
};

/** One cable from every device to every server. Each keeps its own lane, nested so bends stay parallel. */
export function cables({ devices, servers, scale, setback, lane }: Street): string[] {
  const bend = 13 * scale;
  return devices.flatMap((device, deviceIndex) =>
    servers.map((server, serverIndex) => {
      const [deviceX, deviceY] = groundAt(device.at);
      const [serverX, serverY] = groundAt(server.at);
      const nested = deviceIndex === 0 ? serverIndex : servers.length - 1 - serverIndex;
      const laneY = serverY + setback + (deviceIndex * servers.length + nested) * lane;
      const leaveX = deviceX + (serverIndex - 1) * (deviceIndex === 0 ? -lane : lane);
      const arriveX = serverX + (deviceIndex - 0.5) * lane * 1.5;
      const corners = [
        project([leaveX, deviceY]),
        project([leaveX, laneY]),
        project([arriveX, laneY]),
        project([arriveX, serverY]),
      ];
      return roundedPath(corners, bend);
    }),
  );
}
