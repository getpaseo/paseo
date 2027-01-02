import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { execCommand } from "../utils/spawn.js";
import { windowsPowerShellPath } from "./managed-processes/managed-processes.js";

const execFileAsync = promisify(execFile);

export type HostMachineKind =
  | "laptop"
  | "desktop"
  | "mini"
  | "workstation"
  | "cloud"
  | "container"
  | "board"
  | "server";

export type HostMachineModelKind = "macbook" | "imac" | "mac-mini" | "mac-studio" | "mac-pro";

export interface DetectedHostMachine {
  kind: HostMachineKind | null;
  modelKind: HostMachineModelKind | null;
}

const PROBE_TIMEOUT_MS = 1_500;

export function classifyMacModelKind(
  model: string | null | undefined,
): HostMachineModelKind | null {
  const normalized = model?.trim().toLowerCase() ?? "";
  if (!normalized) return null;
  if (normalized.includes("macbook")) return "macbook";
  if (normalized.includes("macmini") || normalized.includes("mac mini")) return "mac-mini";
  if (normalized.includes("imac")) return "imac";
  if (normalized.includes("macstudio") || normalized.includes("mac studio")) return "mac-studio";
  if (normalized.includes("macpro") || normalized.includes("mac pro")) return "mac-pro";
  return null;
}

function coarseKindForMacModelKind(modelKind: HostMachineModelKind): HostMachineKind {
  switch (modelKind) {
    case "macbook":
      return "laptop";
    case "mac-mini":
      return "mini";
    case "imac":
      return "desktop";
    case "mac-studio":
    case "mac-pro":
      return "workstation";
  }
}

export function classifyMacModel(model: string | null | undefined): HostMachineKind | null {
  const modelKind = classifyMacModelKind(model);
  return modelKind ? coarseKindForMacModelKind(modelKind) : null;
}

export interface LinuxMachineProbeInput {
  hasContainerMarker: boolean;
  procVersion: string | null;
  deviceTreeModel: string | null;
  sysVendor: string | null;
  productName: string | null;
  biosVendor: string | null;
  boardVendor: string | null;
  chassisType: string | null;
}

const BOARD_PATTERNS = [
  "raspberry pi",
  "orange pi",
  "banana pi",
  "rock pi",
  "jetson",
  "beaglebone",
  "odroid",
  "pine64",
  "radxa",
] as const;

const CLOUD_OR_VM_MARKERS = [
  "amazon",
  "aws",
  "ec2",
  "google",
  "gce",
  "digitalocean",
  "hetzner",
  "linode",
  "akamai",
  "vultr",
  "ovh",
  "scaleway",
  "oracle",
  "qemu",
  "kvm",
  "vmware",
  "virtualbox",
  "xen",
  "bochs",
  "parallels",
  "proxmox",
  "hyper-v",
  "virtual machine",
  "openstack",
  "upcloud",
  "fly.io",
] as const;

const LAPTOP_CHASSIS_TYPES = new Set([8, 9, 10, 11, 14, 30, 31, 32]);
const DESKTOP_CHASSIS_TYPES = new Set([3, 4, 5, 6, 7, 13, 15, 16]);
const SERVER_CHASSIS_TYPES = new Set([17, 23, 25, 28, 29]);

function classifyChassisType(value: string | null): HostMachineKind | null {
  const chassis = Number.parseInt(value?.trim() ?? "", 10);
  if (LAPTOP_CHASSIS_TYPES.has(chassis)) return "laptop";
  if (chassis === 35) return "mini";
  if (DESKTOP_CHASSIS_TYPES.has(chassis)) return "desktop";
  if (SERVER_CHASSIS_TYPES.has(chassis)) return "server";
  return null;
}

export function classifyLinuxMachine(input: LinuxMachineProbeInput): HostMachineKind | null {
  if (input.hasContainerMarker) {
    return "container";
  }

  const procVersion = input.procVersion?.toLowerCase() ?? "";
  if (procVersion.includes("microsoft") || procVersion.includes("wsl")) {
    return "desktop";
  }

  const deviceTree = input.deviceTreeModel?.toLowerCase() ?? "";
  if (deviceTree && BOARD_PATTERNS.some((pattern) => deviceTree.includes(pattern))) {
    return "board";
  }

  const dmiText = [input.sysVendor, input.productName, input.biosVendor, input.boardVendor]
    .filter((value): value is string => Boolean(value))
    .join(" ")
    .toLowerCase();

  if (dmiText && CLOUD_OR_VM_MARKERS.some((marker) => dmiText.includes(marker))) {
    return "cloud";
  }

  return classifyChassisType(input.chassisType);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readTrimmedFile(path: string): Promise<string | null> {
  try {
    const content = (await readFile(path, "utf8")).replaceAll("\u0000", "").trim();
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

export function parseMacIoregProductName(output: string): string | null {
  const productMatch = output.match(/"product-name"\s*=\s*<"([^"]+)">/i);
  if (productMatch?.[1]?.trim()) {
    return productMatch[1].trim();
  }
  const modelMatch = output.match(/"model"\s*=\s*<"([^"]+)">/i);
  return modelMatch?.[1]?.trim() ?? null;
}

interface MacProbeOptions {
  encoding: "utf8";
  timeout: number;
}

interface MacProbeResult {
  stdout: string;
}

type RunMacProbe = (
  file: string,
  args: string[],
  options: MacProbeOptions,
) => Promise<MacProbeResult>;

async function detectMacMachine(runProbe: RunMacProbe): Promise<DetectedHostMachine> {
  // On Apple Silicon the expert node can return a generic identifier while
  // the IOPlatformDevice product node carries the product name (issue #10997).
  const probes: string[][] = [
    ["-rd1", "-c", "IOPlatformExpertDevice"],
    ["-r", "-c", "IOPlatformDevice", "-k", "product-name", "-d", "1"],
  ];
  for (const args of probes) {
    try {
      const { stdout } = await runProbe("/usr/sbin/ioreg", args, {
        encoding: "utf8",
        timeout: PROBE_TIMEOUT_MS,
      });
      const modelKind = classifyMacModelKind(parseMacIoregProductName(stdout));
      if (modelKind) {
        return { kind: coarseKindForMacModelKind(modelKind), modelKind };
      }
    } catch {
      // Try the next probe.
    }
  }

  try {
    const { stdout } = await runProbe("/usr/sbin/sysctl", ["-n", "hw.model"], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
    });
    const modelKind = classifyMacModelKind(stdout);
    if (modelKind) {
      return { kind: coarseKindForMacModelKind(modelKind), modelKind };
    }
    return { kind: null, modelKind: null };
  } catch {
    return { kind: null, modelKind: null };
  }
}

type RunWindowsProbe = () => Promise<{ stdout: string }>;

function queryWindowsChassisTypes(): Promise<{ stdout: string }> {
  return execCommand(
    windowsPowerShellPath(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_SystemEnclosure -ErrorAction Stop).ChassisTypes",
    ],
    { timeout: PROBE_TIMEOUT_MS },
  );
}

async function detectWindowsMachineKind(
  runProbe: RunWindowsProbe,
): Promise<HostMachineKind | null> {
  try {
    const { stdout } = await runProbe();
    for (const chassisType of stdout.split("\n")) {
      const kind = classifyChassisType(chassisType);
      if (kind) return kind;
    }
    return null;
  } catch {
    return null;
  }
}

interface DetectHostMachineKindOptions {
  platform?: NodeJS.Platform;
  runMacProbe?: RunMacProbe;
  runWindowsProbe?: RunWindowsProbe;
}

export async function detectHostMachine({
  platform = process.platform,
  runMacProbe = execFileAsync,
  runWindowsProbe = queryWindowsChassisTypes,
}: DetectHostMachineKindOptions = {}): Promise<DetectedHostMachine> {
  if (platform === "darwin") {
    return detectMacMachine(runMacProbe);
  }
  if (platform === "win32") {
    return { kind: await detectWindowsMachineKind(runWindowsProbe), modelKind: null };
  }
  if (platform === "linux") {
    const [
      hasDockerEnv,
      hasContainerEnv,
      procVersion,
      deviceTreeModel,
      sysVendor,
      productName,
      biosVendor,
      boardVendor,
      chassisType,
    ] = await Promise.all([
      fileExists("/.dockerenv"),
      fileExists("/run/.containerenv"),
      readTrimmedFile("/proc/version"),
      readTrimmedFile("/proc/device-tree/model"),
      readTrimmedFile("/sys/class/dmi/id/sys_vendor"),
      readTrimmedFile("/sys/class/dmi/id/product_name"),
      readTrimmedFile("/sys/class/dmi/id/bios_vendor"),
      readTrimmedFile("/sys/class/dmi/id/board_vendor"),
      readTrimmedFile("/sys/class/dmi/id/chassis_type"),
    ]);
    return {
      kind: classifyLinuxMachine({
        hasContainerMarker: hasDockerEnv || hasContainerEnv,
        procVersion,
        deviceTreeModel,
        sysVendor,
        productName,
        biosVendor,
        boardVendor,
        chassisType,
      }),
      modelKind: null,
    };
  }
  return { kind: null, modelKind: null };
}

export async function detectHostMachineKind(
  options: DetectHostMachineKindOptions = {},
): Promise<HostMachineKind | null> {
  return (await detectHostMachine(options)).kind;
}

let cachedMachine: DetectedHostMachine | undefined;
let pendingMachine: Promise<DetectedHostMachine> | null = null;

function primeHostMachine(): Promise<DetectedHostMachine> {
  if (cachedMachine !== undefined) {
    return Promise.resolve(cachedMachine);
  }
  if (!pendingMachine) {
    pendingMachine = detectHostMachine()
      .then((detected) => {
        cachedMachine = detected;
        return detected;
      })
      .catch(() => {
        const empty: DetectedHostMachine = { kind: null, modelKind: null };
        cachedMachine = empty;
        return empty;
      });
  }
  return pendingMachine;
}

export function primeHostMachineKind(): Promise<HostMachineKind | null> {
  return primeHostMachine().then((detected) => detected.kind);
}

export function getCachedHostMachineKind(): HostMachineKind | null {
  return cachedMachine?.kind ?? null;
}

export function getCachedHostMachineModelKind(): HostMachineModelKind | null {
  return cachedMachine?.modelKind ?? null;
}
