import { describe, expect, it } from "vitest";
import {
  classifyLinuxMachine,
  classifyMacModel,
  classifyMacModelKind,
  detectHostMachine,
  detectHostMachineKind,
  parseMacIoregProductName,
  type LinuxMachineProbeInput,
} from "./host-machine-kind";

function linuxProbe(overrides: Partial<LinuxMachineProbeInput> = {}): LinuxMachineProbeInput {
  return {
    hasContainerMarker: false,
    procVersion: null,
    deviceTreeModel: null,
    sysVendor: null,
    productName: null,
    biosVendor: null,
    boardVendor: null,
    chassisType: null,
    ...overrides,
  };
}

describe("classifyMacModel", () => {
  it.each([
    ["MacBookPro18,3", "laptop"],
    ["MacBookAir10,1", "laptop"],
    ["Macmini9,1", "mini"],
    ["iMac21,1", "desktop"],
    ["MacStudio1,1", "workstation"],
    ["MacPro7,1", "workstation"],
    ["Mac15,6", null],
    ["", null],
    [null, null],
  ] as const)("maps %s to %s", (model, expected) => {
    expect(classifyMacModel(model)).toBe(expected);
  });

  it("extracts Apple Silicon product-name from ioreg output", () => {
    const ioreg = `
      "model" = <"Mac15,6">
      "product-name" = <"MacBook Pro">
    `;
    expect(classifyMacModel(parseMacIoregProductName(ioreg))).toBe("laptop");
    expect(classifyMacModelKind(parseMacIoregProductName(ioreg))).toBe("macbook");
  });

  it.each([
    ["MacBookPro18,3", "macbook"],
    ["MacBookAir10,1", "macbook"],
    ["Macmini9,1", "mac-mini"],
    ["Mac mini (2024)", "mac-mini"],
    ["iMac21,1", "imac"],
    ["MacStudio1,1", "mac-studio"],
    ["Mac Studio", "mac-studio"],
    ["MacPro7,1", "mac-pro"],
    ["Mac Pro", "mac-pro"],
    ["Mac15,6", null],
    ["", null],
    [null, null],
  ] as const)("maps %s to specific model kind %s", (model, expected) => {
    expect(classifyMacModelKind(model)).toBe(expected);
  });
});

describe("classifyLinuxMachine", () => {
  it("detects containers before VM or chassis markers", () => {
    expect(
      classifyLinuxMachine(
        linuxProbe({ hasContainerMarker: true, sysVendor: "Hetzner", chassisType: "17" }),
      ),
    ).toBe("container");
  });

  it("detects WSL as desktop", () => {
    expect(
      classifyLinuxMachine(
        linuxProbe({ procVersion: "Linux version 5.15.153.1-microsoft-standard-WSL2" }),
      ),
    ).toBe("desktop");
  });

  it("detects single-board PCs from device-tree model", () => {
    expect(
      classifyLinuxMachine(linuxProbe({ deviceTreeModel: "Raspberry Pi 5 Model B Rev 1.0" })),
    ).toBe("board");
  });

  it("detects cloud VMs and hypervisors from DMI metadata", () => {
    expect(classifyLinuxMachine(linuxProbe({ sysVendor: "Hetzner", productName: "vServer" }))).toBe(
      "cloud",
    );
    expect(classifyLinuxMachine(linuxProbe({ sysVendor: "Amazon EC2" }))).toBe("cloud");
    expect(classifyLinuxMachine(linuxProbe({ biosVendor: "QEMU" }))).toBe("cloud");
  });

  it("classifies bare-metal Linux machines by SMBIOS chassis type", () => {
    expect(classifyLinuxMachine(linuxProbe({ sysVendor: "LENOVO", chassisType: "10" }))).toBe(
      "laptop",
    );
    expect(classifyLinuxMachine(linuxProbe({ sysVendor: "ASUS", chassisType: "35" }))).toBe("mini");
    expect(classifyLinuxMachine(linuxProbe({ sysVendor: "Dell Inc.", chassisType: "3" }))).toBe(
      "desktop",
    );
    expect(classifyLinuxMachine(linuxProbe({ sysVendor: "Supermicro", chassisType: "23" }))).toBe(
      "server",
    );
  });

  it("returns null when no marker matches", () => {
    expect(classifyLinuxMachine(linuxProbe())).toBeNull();
  });
});

describe("Apple Silicon host icon (issue #10997)", () => {
  const expertCommand = "/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice";
  const productCommand = "/usr/sbin/ioreg -r -c IOPlatformDevice -k product-name -d 1";
  const sysctlCommand = "/usr/sbin/sysctl -n hw.model";
  const expertDeviceOutput = `
    "compatible" = <"J516sAP","Mac15,7","AppleARM">
    "model" = <"Mac15,7">
  `;
  const platformDeviceOutput = `
    +-o product  <class IOPlatformDevice>
      "product-name" = <"MacBook Pro (16-inch, Nov 2023)">
  `;

  function macProbe(outputs: Map<string, string>) {
    const calls: string[] = [];
    async function run(file: string, args: string[]): Promise<{ stdout: string }> {
      const command = [file, ...args].join(" ");
      calls.push(command);
      const stdout = outputs.get(command);
      if (stdout === undefined) throw new Error(`No fixture for ${command}`);
      return { stdout };
    }
    return { calls, run };
  }

  it("detects a laptop using IOPlatformDevice when the expert node gives a generic ID", async () => {
    const probe = macProbe(
      new Map([
        [expertCommand, expertDeviceOutput],
        [productCommand, platformDeviceOutput],
        [sysctlCommand, "Mac15,7\n"],
      ]),
    );
    expect(await detectHostMachineKind({ platform: "darwin", runMacProbe: probe.run })).toBe(
      "laptop",
    );
    expect(await detectHostMachine({ platform: "darwin", runMacProbe: probe.run })).toEqual({
      kind: "laptop",
      modelKind: "macbook",
    });
  });

  it("distinguishes Mac Studio and Mac Pro model kinds while preserving workstation fallback", async () => {
    const studioProbe = macProbe(
      new Map([[expertCommand, `"model" = <"Mac14,13">\n"product-name" = <"Mac Studio">`]]),
    );
    const proProbe = macProbe(
      new Map([[expertCommand, `"model" = <"Mac14,8">\n"product-name" = <"Mac Pro">`]]),
    );
    expect(await detectHostMachine({ platform: "darwin", runMacProbe: studioProbe.run })).toEqual({
      kind: "workstation",
      modelKind: "mac-studio",
    });
    expect(await detectHostMachine({ platform: "darwin", runMacProbe: proProbe.run })).toEqual({
      kind: "workstation",
      modelKind: "mac-pro",
    });
  });

  it("stops probing when the expert node identifies the Mac", async () => {
    const intel = `"model" = <"MacBookPro16,1">
"product-name" = <"MacBook Pro">`;
    const probe = macProbe(new Map([[expertCommand, intel]]));
    expect(await detectHostMachineKind({ platform: "darwin", runMacProbe: probe.run })).toBe(
      "laptop",
    );
    expect(probe.calls).toHaveLength(1);
  });

  it("uses sysctl when the expert node is generic and the product probe fails", async () => {
    const probe = macProbe(
      new Map([
        [expertCommand, expertDeviceOutput],
        [sysctlCommand, "Macmini8,1\n"],
      ]),
    );
    expect(await detectHostMachineKind({ platform: "darwin", runMacProbe: probe.run })).toBe(
      "mini",
    );
    expect(probe.calls).toContain(productCommand);
  });
});

describe("Windows host icon", () => {
  function windowsProbe(stdout: string) {
    return async () => ({ stdout });
  }

  it.each([
    ["a laptop", "10\r\n", "laptop"],
    ["a tower PC", "3\r\n", "desktop"],
    ["a mini PC", "35\r\n", "mini"],
    ["a rack server", "23\r\n", "server"],
    ["a laptop in a docking station", "12\r\n10\r\n", "laptop"],
    ["a chassis type with no matching icon", "1\r\n", null],
    ["no enclosure data", "", null],
  ])("resolves %s", async (_machine, stdout, expected) => {
    expect(
      await detectHostMachineKind({ platform: "win32", runWindowsProbe: windowsProbe(stdout) }),
    ).toBe(expected);
  });

  it("leaves the kind unknown when PowerShell cannot run the query", async () => {
    expect(
      await detectHostMachineKind({
        platform: "win32",
        runWindowsProbe: async () => {
          throw new Error("CouldNotAutoloadMatchingModule");
        },
      }),
    ).toBeNull();
  });
});
