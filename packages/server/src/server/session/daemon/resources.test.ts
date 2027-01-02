import { describe, expect, it } from "vitest";
import {
  collectHostResourcesSnapshot,
  parseDrmFdinfoVram,
  parseListeningTcpText,
  parseLsofListeningPorts,
  parseMacIoregGpu,
  parseMacNetstatIbn,
  parseMacPsEnvOutput,
  parseMacPsOutput,
  parseMacSwapUsage,
  parseNetDevText,
  parsePsiText,
  parseSsTcpOutput,
} from "./resources.js";

describe("daemon host resources collector", () => {
  it("parses PSI, /proc/net/dev, and listening TCP sockets", () => {
    const psi = parsePsiText(
      "some avg10=1.25 avg60=0.50 avg300=0.10 total=12345\nfull avg10=0.20 avg60=0.05 avg300=0.00 total=999\n",
    );
    expect(psi).toEqual({
      someAvg10: 1.25,
      someAvg60: 0.5,
      someAvg300: 0.1,
      fullAvg10: 0.2,
      fullAvg60: 0.05,
      fullAvg300: 0,
    });

    const net = parseNetDevText(
      [
        "Inter-|   Receive |  Transmit",
        " face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed",
        "    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0",
        "  eth0: 50000 100 0 0 0 0 0 0 25000 50 0 0 0 0 0 0",
      ].join("\n"),
    );
    expect(net.has("lo")).toBe(false);
    expect(net.get("eth0")).toEqual({ rx: 50000, tx: 25000 });

    const tcp = parseListeningTcpText(
      [
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
        "   0: 0100007F:1A6F 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 987654 1 0000 100 0 0 10 0",
        "   1: 0100007F:0BB8 0100007F:C000 01 00000000:00000000 00:00000000 00000000  1000        0 111111 1 0000 100 0 0 10 0",
      ].join("\n"),
    );
    expect(tcp.get(987654)).toBe(0x1a6f);
    expect(tcp.has(111111)).toBe(false);
  });

  it("parses Linux ss TCP bytes and DRM fdinfo VRAM", () => {
    const ss = [
      'ESTAB 0 0 192.168.0.77:47898 104.18.11.66:443 users:(("node",pid=4242,fd=19))',
      "\t cubic rtt:7.6 bytes_sent:2248 bytes_acked:2249 bytes_received:9556",
    ].join("\n");
    const parsed = parseSsTcpOutput(ss);
    expect(parsed.get("4242|192.168.0.77:47898|104.18.11.66:443")).toEqual({
      pid: 4242,
      rx: 9556,
      tx: 2248,
    });
    expect(
      parseDrmFdinfoVram(
        "drm-driver:\tamdgpu\ndrm-resident-vram:\t270216 KiB\ndrm-memory-vram:\t512000 KiB\n",
      ),
    ).toBe(270216 * 1024);
  });

  it("parses macOS swap, netstat, ps, and IOAccelerator GPU telemetry", () => {
    expect(parseMacSwapUsage("total = 2048.00M  used = 512.00M  free = 1536.00M")).toEqual({
      total: 2048 * 1024 * 1024,
      used: 512 * 1024 * 1024,
    });
    const net = parseMacNetstatIbn(
      [
        "Name  Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll",
        "lo0   16384 <Link#1>                         1000     0     500000     1000     0     500000     0",
        "en0   1500  <Link#6>    aa:bb:cc:dd:ee:ff    2000     0    9000000     1500     0    4000000     0",
      ].join("\n"),
    );
    expect(net.has("lo0")).toBe(false);
    expect(net.get("en0")).toEqual({ rx: 9000000, tx: 4000000 });

    const procs = parseMacPsOutput("  100 1 12.5 4096 /usr/local/bin/node server.js\n");
    expect(procs).toEqual([
      { pid: 100, parent: 1, cpu: 12.5, rssBytes: 4096 * 1024, name: "node", args: "server.js" },
    ]);

    const gpus = parseMacIoregGpu(
      '+-o AGXAccelerator\n  "IOClass" = "AGXAcceleratorG15X"\n  "model" = "Apple M3 Max"\n  "PerformanceStatistics" = {"Device Utilization %"=42,"In use system memory"=1073741824}\n',
    );
    expect(gpus).toEqual([
      {
        id: "gpu0",
        name: "Apple M3 Max",
        driver: "AGXAcceleratorG15X",
        utilization: 42,
        vramUsed: 1073741824,
        vramTotal: null,
      },
    ]);

    const owners = parseMacPsEnvOutput(
      "  200 node server.js HOME=/Users/me PASEO_AGENT_ID=ag-1 PASEO_AGENT_CWD=/w/app PASEO_WORKSPACE_ID=ws-1\n  201 bash PASEO_SCRIPT_NAME=dev PASEO_WORKSPACE_ID=ws-1\n",
    );
    expect(owners.get(200)).toEqual({
      ownerKind: "agent",
      ownerId: "ag-1",
      ownerCwd: "/w/app",
      ownerWorkspace: "ws-1",
    });
    expect(owners.get(201)).toEqual({
      ownerKind: "script",
      ownerName: "dev",
      ownerWorkspace: "ws-1",
    });

    const ports = parseLsofListeningPorts("p200\nn*:3000\nn127.0.0.1:8080\np201\nn[::1]:5173\n");
    expect(ports.get(200)).toEqual([3000, 8080]);
    expect(ports.get(201)).toEqual([5173]);
  });

  it("collects a live on-demand snapshot with host cores, memory, and mounts", async () => {
    const snap = await collectHostResourcesSnapshot(true);
    expect(snap.cores).toBeGreaterThan(0);
    expect(snap.totalMemory).toBeGreaterThan(0);
    expect(snap.hostname.length).toBeGreaterThan(0);
    expect(snap.processes.length).toBeGreaterThan(0);
  });
});
