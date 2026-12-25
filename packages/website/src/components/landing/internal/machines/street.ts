// Where each machine stands and how the cables run between them: devices in front, servers behind,
// one bundle of cables along the street that separates the two.

import type { AGENT_ICONS } from "~/components/agent-icons";
import type { MachineKind } from "./drawings";
import { groundAt, type Point, project, roundedPath } from "./isometry";

export interface Machine {
  kind: MachineKind;
  name: string;
  agents: ReadonlyArray<{ agent: keyof typeof AGENT_ICONS; task: string }>;
}

/** The machines in front, which people hold or sit at. */
export const DEVICES: readonly Machine[] = [
  {
    kind: "laptop",
    name: "MacBook Pro",
    agents: [{ agent: "claude-code", task: "Paseo homepage" }],
  },
  { kind: "phone", name: "iPhone", agents: [] },
];

/** The machines behind, which every device reaches. */
export const SERVERS: readonly Machine[] = [
  {
    kind: "server",
    name: "devbox",
    agents: [
      { agent: "codex", task: "Fix relay handshake race" },
      { agent: "claude-code", task: "Speed up the test suite" },
    ],
  },
  {
    kind: "mini",
    name: "mac-mini",
    agents: [
      { agent: "opencode", task: "Fix menu bar icon" },
      { agent: "codex", task: "Run the iOS tests" },
    ],
  },
  {
    kind: "tower",
    name: "workstation",
    agents: [{ agent: "pi", task: "Update Docker setup docs" }],
  },
];

/** How the same machines are laid out at one size of the picture. */
export interface Street {
  width: number;
  height: number;
  /** The size of a drawn machine. */
  scale: number;
  /** From a server's ground point to the nearest cable lane, and between two lanes. */
  setback: number;
  lane: number;
  /** Whether each name has its machine's agents under it. */
  showsAgents: boolean;
  /** Where each machine stands, and the top left corner of its name. */
  places: Record<MachineKind, { at: Point; label: Point }>;
}

export const WIDE_STREET: Street = {
  width: 1048,
  height: 590,
  scale: 1.08,
  setback: 100,
  lane: 9,
  showsAgents: true,
  places: {
    laptop: { at: [150, 330], label: [72, 404] },
    phone: { at: [298, 415.5], label: [276, 460] },
    server: { at: [536, 262], label: [494, 44] },
    mini: { at: [712, 363.6], label: [648, 220] },
    tower: { at: [888, 465.2], label: [830, 262] },
  },
};

/** The same street for a narrow screen, closer together and with the names alone. */
export const NARROW_STREET: Street = {
  width: 360,
  height: 300,
  scale: 0.5,
  setback: 46,
  lane: 5,
  showsAgents: false,
  places: {
    laptop: { at: [54, 180], label: [16, 218] },
    phone: { at: [118, 217], label: [104, 242] },
    server: { at: [166, 112], label: [143, 26] },
    mini: { at: [242, 155.9], label: [212, 104] },
    tower: { at: [318, 199.8], label: [278, 118] },
  },
};

/** One cable from every device to every server. Each keeps its own lane, nested so bends stay parallel. */
export function cables({ places, scale, setback, lane }: Street): string[] {
  const bend = 13 * scale;
  return DEVICES.flatMap((device, deviceIndex) =>
    SERVERS.map((server, serverIndex) => {
      const [deviceX, deviceY] = groundAt(places[device.kind].at);
      const [serverX, serverY] = groundAt(places[server.kind].at);
      const nested = deviceIndex === 0 ? serverIndex : SERVERS.length - 1 - serverIndex;
      const laneY = serverY + setback + (deviceIndex * SERVERS.length + nested) * lane;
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
