import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ResourcePsi {
  someAvg10: number;
  someAvg60: number;
  someAvg300: number;
  fullAvg10: number;
  fullAvg60: number;
  fullAvg300: number;
}

export interface ResourceGpu {
  id: string;
  name: string;
  driver: string;
  pciSlot?: string;
  utilization?: number | null;
  vramUsed?: number | null;
  vramTotal?: number | null;
}

export interface ResourceProcess {
  pid: number;
  parent: number;
  started: number;
  name: string;
  args: string;
  ownerKind: "agent" | "terminal" | "script" | "paseo";
  ownerId?: string;
  ownerCwd?: string;
  ownerWorkspace?: string;
  ownerName?: string;
  cpu: number;
  memory: number;
  diskRead: number;
  diskWrite: number;
  netRx?: number;
  netTx?: number;
  gpu?: number;
  vram?: number;
  threads?: number;
  openFds?: number;
  listeningPorts?: number[];
}

export interface ResourceMount {
  mountPoint: string;
  fstype: string;
  source: string;
  readOnly: boolean;
  totalBytes: number;
  availBytes: number;
  usedBytes: number;
  filesTotal?: number;
  filesFree?: number;
}

export interface ResourceNvme {
  device: string;
  model: string;
  tempC: number | null;
  warnC: number | null;
  critC: number | null;
  linkSpeed: string;
  linkWidth: string;
}

export interface ResourceNetIface {
  name: string;
  rxBps: number;
  txBps: number;
}

export interface ResourcesSnapshot {
  hostname: string;
  platform: string;
  sampledAtMs: number;
  cores: number;
  totalMemory: number;
  availableMemory: number;
  swapTotal: number;
  swapUsed: number;
  zramOrigBytes: number;
  zramComprBytes: number;
  zramCount: number;
  oomKillsDelta: number;
  dirtyBytes: number;
  writebackBytes: number;
  pageCacheBytes: number;
  diskTotal: number | null;
  diskFree: number | null;
  inotifyInstances: number;
  inotifyWatches: number;
  inotifyMaxWatches: number;
  inotifyMaxInstances: number;
  psiCpu: ResourcePsi | null;
  psiMem: ResourcePsi | null;
  psiIo: ResourcePsi | null;
  netTotalRxBps: number;
  netTotalTxBps: number;
  netIfaces: ResourceNetIface[];
  hasNetIo?: boolean;
  gpus?: ResourceGpu[];
  nvme: ResourceNvme[];
  mounts: ResourceMount[];
  processes: ResourceProcess[];
}

interface PrevSampleState {
  sampledAtMs: number;
  procTicks: Map<string, { ticks: number; readBytes: number; writeBytes: number }>;
  procSockets: Map<string, { rx: number; tx: number }>;
  netTotals: Map<string, { rx: number; tx: number }>;
  oomKills: number | null;
}

const LOCAL_FS_TYPES = new Set([
  "btrfs",
  "ext4",
  "ext3",
  "ext2",
  "xfs",
  "zfs",
  "f2fs",
  "bcachefs",
  "vfat",
  "exfat",
  "ntfs3",
  "apfs",
]);

const SKIP_MOUNT_PREFIXES = ["/proc", "/sys", "/dev", "/run/credentials", "/snap"];
const STATFS_TIMEOUT_MS = 250;
const MAX_TRACKED_FDS = 256;
const CLK_TCK = 100;

let prevState: PrevSampleState | null = null;

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function runCmd(cmd: string, args: string[], timeoutMs = 800): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return null;
  }
}

export function parseDrmFdinfoVram(text: string): number {
  let resident = 0;
  let memory = 0;
  for (const line of text.split("\n")) {
    const m =
      /^(drm-resident-vram\w*|drm-memory-vram\w*|drm-resident-local0|drm-memory-local0):\s*(\d+)\s*(\w*)/.exec(
        line.trim(),
      );
    if (!m) continue;
    let val = Number(m[2]);
    if (!Number.isFinite(val)) continue;
    const unit = m[3].toLowerCase();
    if (unit === "kib" || unit === "kb") val *= 1024;
    else if (unit === "mib" || unit === "mb") val *= 1024 * 1024;
    else if (unit === "gib" || unit === "gb") val *= 1024 * 1024 * 1024;
    if (m[1].startsWith("drm-resident-")) resident += val;
    else memory += val;
  }
  return resident > 0 ? resident : memory;
}

function parseSsEntry(
  header: string,
  detail: string,
): { key: string; pid: number; rx: number; tx: number } | null {
  const cols = header.split(/\s+/);
  if (cols.length < 5) return null;
  const pidMatch = /pid=(\d+)/.exec(header);
  const pid = pidMatch ? Number(pidMatch[1]) : 0;
  if (!Number.isFinite(pid) || pid <= 0) return null;
  const rxMatch = /bytes_received:(\d+)/.exec(detail);
  const sentMatch = /bytes_sent:(\d+)/.exec(detail) ?? /bytes_acked:(\d+)/.exec(detail);
  if (!rxMatch && !sentMatch) return null;
  const rx = rxMatch ? Number(rxMatch[1]) : 0;
  const tx = sentMatch ? Number(sentMatch[1]) : 0;
  if (!Number.isFinite(rx) || !Number.isFinite(tx)) return null;
  return { key: `${pid}|${cols[3]}|${cols[4]}`, pid, rx, tx };
}

export function parseSsTcpOutput(
  text: string,
): Map<string, { pid: number; rx: number; tx: number }> {
  const out = new Map<string, { pid: number; rx: number; tx: number }>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i]?.trim();
    if (!header || header.startsWith("State")) continue;
    const infoLine = lines[i + 1]?.trim() ?? "";
    const detail = infoLine.startsWith("ESTAB") || infoLine.startsWith("CLOSE") ? "" : infoLine;
    if (detail) i += 1;
    const entry = parseSsEntry(header, detail);
    if (entry) {
      out.set(entry.key, { pid: entry.pid, rx: entry.rx, tx: entry.tx });
    }
  }
  return out;
}

export function parseMacSwapUsage(text: string): { total: number; used: number } {
  const parseUnit = (raw: string): number => {
    const m = /([\d.]+)\s*([KMGTP]?)/i.exec(raw);
    if (!m) return 0;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return 0;
    switch (m[2].toUpperCase()) {
      case "K":
        return Math.round(n * 1024);
      case "M":
        return Math.round(n * 1024 * 1024);
      case "G":
        return Math.round(n * 1024 * 1024 * 1024);
      case "T":
        return Math.round(n * 1024 * 1024 * 1024 * 1024);
      default:
        return Math.round(n);
    }
  };
  const totalM = /total\s*=\s*([\d.]+\s*[KMGTP]?)/i.exec(text);
  const usedM = /used\s*=\s*([\d.]+\s*[KMGTP]?)/i.exec(text);
  return {
    total: totalM ? parseUnit(totalM[1]) : 0,
    used: usedM ? parseUnit(usedM[1]) : 0,
  };
}

export function parseMacNetstatIbn(text: string): Map<string, { rx: number; tx: number }> {
  const out = new Map<string, { rx: number; tx: number }>();
  const lines = text.split("\n");
  if (lines.length < 2) return out;
  const headers = lines[0].trim().split(/\s+/);
  const ibytesIdx = headers.indexOf("Ibytes");
  const obytesIdx = headers.indexOf("Obytes");
  if (ibytesIdx < 0 || obytesIdx < 0) return out;
  for (const line of lines.slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length <= Math.max(ibytesIdx, obytesIdx)) continue;
    const name = cols[0];
    if (!name || name === "lo0" || !cols[2]?.startsWith("<Link#")) continue;
    // Link rows may omit the Address column if interface has no MAC address.
    const offset = cols.length - headers.length;
    const rx = Number(cols[ibytesIdx + offset]);
    const tx = Number(cols[obytesIdx + offset]);
    if (Number.isFinite(rx) && Number.isFinite(tx)) {
      out.set(name, { rx, tx });
    }
  }
  return out;
}

export function parseMacPsOutput(text: string): Array<{
  pid: number;
  parent: number;
  cpu: number;
  rssBytes: number;
  name: string;
  args: string;
}> {
  const out: Array<{
    pid: number;
    parent: number;
    cpu: number;
    rssBytes: number;
    name: string;
    args: string;
  }> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (!m) continue;
    const pid = Number(m[1]);
    const parent = Number(m[2]);
    const cpu = Number(m[3]);
    const rssKb = Number(m[4]);
    const full = m[5].trim();
    const spaceIdx = full.indexOf(" ");
    const prog = spaceIdx >= 0 ? full.slice(0, spaceIdx) : full;
    const name = prog.slice(prog.lastIndexOf("/") + 1);
    const args =
      spaceIdx >= 0
        ? full
            .slice(spaceIdx + 1)
            .trim()
            .slice(0, 240)
        : "";
    if (Number.isFinite(pid) && pid > 0) {
      out.push({
        pid,
        parent: Number.isFinite(parent) ? parent : 0,
        cpu: Number.isFinite(cpu) ? Math.round(cpu * 10) / 10 : 0,
        rssBytes: Number.isFinite(rssKb) ? rssKb * 1024 : 0,
        name: name || "proc",
        args,
      });
    }
  }
  return out;
}

export function parseMacIoregGpu(text: string): ResourceGpu[] {
  const gpus: ResourceGpu[] = [];
  const blocks = text.split(/\+-o\s+/);
  let idx = 0;
  for (const block of blocks) {
    if (!block.includes("PerformanceStatistics")) continue;
    const model = /"model"\s*=\s*"([^"]+)"/.exec(block)?.[1] ?? `Apple GPU ${idx}`;
    const driver = /"IOClass"\s*=\s*"([^"]+)"/.exec(block)?.[1] ?? "IOAccelerator";
    const utilM =
      /"Device Utilization %"=(\d+)/.exec(block) ?? /"GPU Activity\(%\)"=(\d+)/.exec(block);
    const usedM =
      /"In use system memory"=(\d+)/.exec(block) ??
      /"vramUsedBytes"=(\d+)/.exec(block) ??
      /"Alloc system memory"=(\d+)/.exec(block);
    const totalMbM = /"VRAM,totalMB"\s*=\s*(\d+)/.exec(block);
    const utilization = utilM ? Math.min(100, Number(utilM[1])) : null;
    const vramUsed = usedM ? Number(usedM[1]) : null;
    const vramTotal = totalMbM ? Number(totalMbM[1]) * 1024 * 1024 : null;
    if (utilization !== null || vramUsed !== null || vramTotal !== null) {
      gpus.push({
        id: `gpu${idx}`,
        name: model,
        driver,
        utilization,
        vramUsed,
        vramTotal,
      });
      idx += 1;
    }
  }
  return gpus;
}

export function parseMacPsEnvOutput(text: string): Map<
  number,
  {
    ownerKind: "agent" | "terminal" | "script" | "paseo";
    ownerId?: string;
    ownerCwd?: string;
    ownerWorkspace?: string;
    ownerName?: string;
  }
> {
  const out = new Map<
    number,
    {
      ownerKind: "agent" | "terminal" | "script" | "paseo";
      ownerId?: string;
      ownerCwd?: string;
      ownerWorkspace?: string;
      ownerName?: string;
    }
  >();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.search(/\s/);
    if (sp <= 0) continue;
    const pid = Number(trimmed.slice(0, sp));
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const rest = trimmed.slice(sp + 1);
    let agentId: string | undefined;
    let agentCwd: string | undefined;
    let terminalId: string | undefined;
    let scriptName: string | undefined;
    let workspaceId: string | undefined;
    for (const tok of rest.split(/\s+/)) {
      if (tok.startsWith("PASEO_AGENT_ID=")) agentId = tok.slice("PASEO_AGENT_ID=".length);
      else if (tok.startsWith("PASEO_AGENT_CWD=")) agentCwd = tok.slice("PASEO_AGENT_CWD=".length);
      else if (tok.startsWith("PASEO_TERMINAL_ID="))
        terminalId = tok.slice("PASEO_TERMINAL_ID=".length);
      else if (tok.startsWith("PASEO_SCRIPT_NAME="))
        scriptName = tok.slice("PASEO_SCRIPT_NAME=".length);
      else if (tok.startsWith("PASEO_WORKSPACE_ID="))
        workspaceId = tok.slice("PASEO_WORKSPACE_ID=".length);
    }
    if (agentId) {
      out.set(pid, {
        ownerKind: "agent",
        ownerId: agentId,
        ownerCwd: agentCwd,
        ownerWorkspace: workspaceId,
      });
    } else if (scriptName) {
      out.set(pid, {
        ownerKind: "script",
        ownerName: scriptName,
        ownerWorkspace: workspaceId,
      });
    } else if (terminalId) {
      out.set(pid, {
        ownerKind: "terminal",
        ownerId: terminalId,
        ownerWorkspace: workspaceId,
      });
    }
  }
  return out;
}

export function parseLsofListeningPorts(text: string): Map<number, number[]> {
  const out = new Map<number, number[]>();
  let curPid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      const pid = Number(line.slice(1));
      curPid = Number.isFinite(pid) && pid > 0 ? pid : 0;
    } else if (line.startsWith("n") && curPid > 0) {
      const colon = line.lastIndexOf(":");
      if (colon < 0) continue;
      const port = Number(line.slice(colon + 1));
      if (!Number.isFinite(port) || port <= 0 || port > 65535) continue;
      const list = out.get(curPid) ?? [];
      if (!list.includes(port)) {
        list.push(port);
        out.set(curPid, list);
      }
    }
  }
  for (const list of out.values()) {
    list.sort((a, b) => a - b);
  }
  return out;
}

export function parsePsiText(text: string): ResourcePsi | null {
  let someAvg10 = 0;
  let someAvg60 = 0;
  let someAvg300 = 0;
  let fullAvg10 = 0;
  let fullAvg60 = 0;
  let fullAvg300 = 0;
  let found = false;

  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    const kind = parts[0];
    if (kind !== "some" && kind !== "full") {
      continue;
    }
    found = true;
    for (const tok of parts.slice(1)) {
      const [k, v] = tok.split("=");
      const num = Number(v);
      if (!Number.isFinite(num)) continue;
      if (kind === "some") {
        if (k === "avg10") someAvg10 = num;
        else if (k === "avg60") someAvg60 = num;
        else if (k === "avg300") someAvg300 = num;
      } else {
        if (k === "avg10") fullAvg10 = num;
        else if (k === "avg60") fullAvg60 = num;
        else if (k === "avg300") fullAvg300 = num;
      }
    }
  }

  return found ? { someAvg10, someAvg60, someAvg300, fullAvg10, fullAvg60, fullAvg300 } : null;
}

export function parseNetDevText(text: string): Map<string, { rx: number; tx: number }> {
  const out = new Map<string, { rx: number; tx: number }>();
  for (const line of text.split("\n").slice(2)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    if (!name || name === "lo") continue;
    const cols = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/);
    if (cols.length < 10) continue;
    const rx = Number(cols[0]);
    const tx = Number(cols[8]);
    if (Number.isFinite(rx) && Number.isFinite(tx)) {
      out.set(name, { rx, tx });
    }
  }
  return out;
}

export function parseListeningTcpText(text: string): Map<number, number> {
  const inodes = new Map<number, number>();
  for (const line of text.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10 || cols[3] !== "0A") continue;
    const addr = cols[1];
    const colon = addr.lastIndexOf(":");
    if (colon < 0) continue;
    const port = Number.parseInt(addr.slice(colon + 1), 16);
    const inode = Number.parseInt(cols[9], 10);
    if (Number.isFinite(port) && port > 0 && Number.isFinite(inode) && inode > 0) {
      inodes.set(inode, port);
    }
  }
  return inodes;
}

function parseMeminfo(text: string): {
  total: number;
  avail: number;
  swapTotal: number;
  swapFree: number;
  dirty: number;
  writeback: number;
  cached: number;
} {
  let total = 0;
  let avail = 0;
  let swapTotal = 0;
  let swapFree = 0;
  let dirty = 0;
  let writeback = 0;
  let cached = 0;
  for (const line of text.split("\n")) {
    const m = /^([^:]+):\s+(\d+)/.exec(line);
    if (!m) continue;
    const bytes = Number(m[2]) * 1024;
    switch (m[1]) {
      case "MemTotal":
        total = bytes;
        break;
      case "MemAvailable":
        avail = bytes;
        break;
      case "SwapTotal":
        swapTotal = bytes;
        break;
      case "SwapFree":
        swapFree = bytes;
        break;
      case "Dirty":
        dirty = bytes;
        break;
      case "Writeback":
        writeback = bytes;
        break;
      case "Cached":
        cached = bytes;
        break;
    }
  }
  return { total, avail, swapTotal, swapFree, dirty, writeback, cached };
}

function parseOomKills(vmstat: string): number | null {
  for (const line of vmstat.split("\n")) {
    if (line.startsWith("oom_kill ")) {
      const val = Number(line.slice("oom_kill ".length).trim());
      return Number.isFinite(val) ? val : null;
    }
  }
  return null;
}

async function statfsWithTimeout(
  target: string,
): Promise<{ total: number; avail: number; filesTotal: number; filesFree: number } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stats = await Promise.race([
      fs.statfs(target),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), STATFS_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (!stats) return null;
    const bsize = Number(stats.bsize);
    return {
      total: Number(stats.blocks) * bsize,
      avail: Number(stats.bavail) * bsize,
      filesTotal: Number(stats.files),
      filesFree: Number(stats.ffree),
    };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function collectZram(): Promise<{ orig: number; compr: number; count: number }> {
  let orig = 0;
  let compr = 0;
  let count = 0;
  try {
    const entries = await fs.readdir("/sys/block");
    for (const name of entries) {
      if (!name.startsWith("zram")) continue;
      const text = await readText(`/sys/block/${name}/mm_stat`);
      if (!text) continue;
      const cols = text.trim().split(/\s+/);
      if (cols.length < 2) continue;
      const o = Number(cols[0]);
      const c = Number(cols[1]);
      if (Number.isFinite(o) && Number.isFinite(c) && (o > 0 || c > 0)) {
        orig += o;
        compr += c;
        count += 1;
      }
    }
  } catch {
    // Ignore when /sys/block is unavailable.
  }
  return { orig, compr, count };
}

function parseMilliCelsius(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n / 1000 : null;
}

async function readNvmeTemps(
  base: string,
): Promise<{ tempC: number | null; warnC: number | null; critC: number | null }> {
  try {
    const children = await fs.readdir(base);
    const hwmon = children.find((c) => c.startsWith("hwmon"));
    if (!hwmon) return { tempC: null, warnC: null, critC: null };
    const [t, w, c] = await Promise.all([
      readText(`${base}/${hwmon}/temp1_input`),
      readText(`${base}/${hwmon}/temp1_max`),
      readText(`${base}/${hwmon}/temp1_crit`),
    ]);
    return {
      tempC: parseMilliCelsius(t),
      warnC: parseMilliCelsius(w),
      critC: parseMilliCelsius(c),
    };
  } catch {
    return { tempC: null, warnC: null, critC: null };
  }
}

async function collectNvme(): Promise<ResourceNvme[]> {
  const out: ResourceNvme[] = [];
  try {
    const entries = await fs.readdir("/sys/class/nvme");
    for (const dev of entries.sort()) {
      if (!dev.startsWith("nvme")) continue;
      const base = `/sys/class/nvme/${dev}`;
      const [modelRaw, speedRaw, widthRaw, temps] = await Promise.all([
        readText(`${base}/model`),
        readText(`${base}/device/current_link_speed`),
        readText(`${base}/device/current_link_width`),
        readNvmeTemps(base),
      ]);
      out.push({
        device: dev,
        model: (modelRaw ?? "").trim(),
        tempC: temps.tempC,
        warnC: temps.warnC,
        critC: temps.critC,
        linkSpeed: (speedRaw ?? "").trim(),
        linkWidth: (widthRaw ?? "").trim(),
      });
    }
  } catch {
    // Ignore when /sys/class/nvme is unavailable.
  }
  return out;
}

async function collectMountsLinux(): Promise<ResourceMount[]> {
  const text = await readText("/proc/self/mountinfo");
  if (!text) return [];
  const seenSources = new Set<string>();
  const candidates: Array<{
    mountPoint: string;
    fstype: string;
    source: string;
    readOnly: boolean;
  }> = [];

  for (const line of text.split("\n")) {
    const sep = line.indexOf(" - ");
    if (sep < 0) continue;
    const left = line.slice(0, sep).split(" ");
    const right = line.slice(sep + 3).split(" ");
    if (left.length < 6 || right.length < 2) continue;
    const mountPoint = left[4].replace(/\\040/g, " ");
    const opts = left[5].split(",");
    const fstype = right[0];
    const source = right[1];
    if (!LOCAL_FS_TYPES.has(fstype)) continue;
    if (SKIP_MOUNT_PREFIXES.some((p) => mountPoint === p || mountPoint.startsWith(`${p}/`))) {
      continue;
    }
    const dedupKey = `${fstype}:${source}`;
    if (seenSources.has(dedupKey)) continue;
    seenSources.add(dedupKey);
    candidates.push({
      mountPoint,
      fstype,
      source,
      readOnly: opts.includes("ro"),
    });
  }

  const results = await Promise.all(
    candidates.slice(0, 16).map(async (c) => {
      const s = await statfsWithTimeout(c.mountPoint);
      if (!s || s.total <= 0) return null;
      return {
        mountPoint: c.mountPoint,
        fstype: c.fstype,
        source: c.source,
        readOnly: c.readOnly,
        totalBytes: s.total,
        availBytes: s.avail,
        usedBytes: Math.max(0, s.total - s.avail),
        filesTotal: s.filesTotal,
        filesFree: s.filesFree,
      } satisfies ResourceMount;
    }),
  );

  return results.filter((m): m is NonNullable<typeof m> => m !== null);
}

interface RawProcEntry {
  pid: number;
  parent: number;
  started: number;
  threads: number;
  name: string;
  ticks: number;
  rssBytes: number;
}

function parseProcStat(pid: number, text: string): RawProcEntry | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close <= open) return null;
  const name = text.slice(open + 1, close);
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  if (fields.length < 22) return null;
  const parent = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const threads = Number(fields[17]);
  const started = Number(fields[19]);
  const rssPages = Number(fields[21]);
  if (
    !Number.isFinite(parent) ||
    !Number.isFinite(utime) ||
    !Number.isFinite(stime) ||
    !Number.isFinite(started)
  ) {
    return null;
  }
  return {
    pid,
    parent,
    started,
    threads: Number.isFinite(threads) && threads > 0 ? threads : 0,
    name,
    ticks: utime + stime,
    rssBytes: Number.isFinite(rssPages) ? rssPages * 4096 : 0,
  };
}

function parseOwnerFromEnv(envBuf: Buffer): {
  ownerKind: "agent" | "terminal" | "script" | "paseo";
  ownerId?: string;
  ownerCwd?: string;
  ownerWorkspace?: string;
  ownerName?: string;
} | null {
  const text = envBuf.toString("utf8");
  let agentId: string | undefined;
  let agentCwd: string | undefined;
  let terminalId: string | undefined;
  let scriptName: string | undefined;
  let workspaceId: string | undefined;
  for (const part of text.split("\0")) {
    if (part.startsWith("PASEO_AGENT_ID=")) agentId = part.slice("PASEO_AGENT_ID=".length);
    else if (part.startsWith("PASEO_AGENT_CWD=")) agentCwd = part.slice("PASEO_AGENT_CWD=".length);
    else if (part.startsWith("PASEO_TERMINAL_ID="))
      terminalId = part.slice("PASEO_TERMINAL_ID=".length);
    else if (part.startsWith("PASEO_SCRIPT_NAME="))
      scriptName = part.slice("PASEO_SCRIPT_NAME=".length);
    else if (part.startsWith("PASEO_WORKSPACE_ID="))
      workspaceId = part.slice("PASEO_WORKSPACE_ID=".length);
  }
  if (agentId) {
    return {
      ownerKind: "agent",
      ownerId: agentId,
      ownerCwd: agentCwd,
      ownerWorkspace: workspaceId,
    };
  }
  if (scriptName) {
    return { ownerKind: "script", ownerName: scriptName, ownerWorkspace: workspaceId };
  }
  if (terminalId) {
    return { ownerKind: "terminal", ownerId: terminalId, ownerWorkspace: workspaceId };
  }
  return null;
}

function parseOptionalNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

async function collectNvidiaGpus(
  gpus: ResourceGpu[],
  nvProcVram: Map<number, number>,
  coveredSlots: Set<string>,
): Promise<void> {
  if ((await readText("/proc/driver/nvidia/version")) === null) return;
  const [gpuOut, appsOut] = await Promise.all([
    runCmd("nvidia-smi", [
      "--query-gpu=index,name,pci.bus_id,utilization.gpu,memory.used,memory.total",
      "--format=csv,noheader,nounits",
    ]),
    runCmd("nvidia-smi", [
      "--query-compute-apps=pid,used_gpu_memory",
      "--format=csv,noheader,nounits",
    ]),
  ]);
  for (const line of (gpuOut ?? "").split("\n")) {
    const cols = line.split(",").map((s) => s.trim());
    if (cols.length < 6) continue;
    const util = parseOptionalNumber(cols[3]);
    const usedMb = parseOptionalNumber(cols[4]);
    const totalMb = parseOptionalNumber(cols[5]);
    const slot = cols[2].toLowerCase().replace(/^00000000:/, "0000:");
    if (slot) coveredSlots.add(slot);
    gpus.push({
      id: `gpu${cols[0]}`,
      name: cols[1] || `NVIDIA GPU ${cols[0]}`,
      driver: "nvidia",
      pciSlot: slot || undefined,
      utilization: util,
      vramUsed: usedMb !== null ? Math.round(usedMb * 1024 * 1024) : null,
      vramTotal: totalMb !== null ? Math.round(totalMb * 1024 * 1024) : null,
    });
  }
  for (const line of (appsOut ?? "").split("\n")) {
    const cols = line.split(",").map((s) => s.trim());
    if (cols.length < 2) continue;
    const pid = Number(cols[0]);
    const mb = Number(cols[1]);
    if (Number.isFinite(pid) && pid > 0 && Number.isFinite(mb) && mb > 0) {
      nvProcVram.set(pid, (nvProcVram.get(pid) ?? 0) + Math.round(mb * 1024 * 1024));
    }
  }
}

async function readDrmCard(card: string, coveredSlots: Set<string>): Promise<ResourceGpu | null> {
  const devDir = `/sys/class/drm/${card}/device`;
  const [uevent, busyRaw, usedRaw, totalRaw] = await Promise.all([
    readText(`${devDir}/uevent`),
    readText(`${devDir}/gpu_busy_percent`),
    readText(`${devDir}/mem_info_vram_used`),
    readText(`${devDir}/mem_info_vram_total`),
  ]);
  const driver = /^DRIVER=(.+)$/m.exec(uevent ?? "")?.[1]?.trim() ?? "drm";
  const slot = /^PCI_SLOT_NAME=(.+)$/m
    .exec(uevent ?? "")?.[1]
    ?.trim()
    ?.toLowerCase();
  if (slot && coveredSlots.has(slot)) return null;
  const util = parseOptionalNumber(busyRaw);
  const vramUsed = parseOptionalNumber(usedRaw);
  const vramTotal = parseOptionalNumber(totalRaw);
  if (util === null && vramUsed === null && (vramTotal === null || vramTotal === 0)) return null;
  return {
    id: card,
    name: `${driver} (${card})`,
    driver,
    pciSlot: slot,
    utilization: util,
    vramUsed,
    vramTotal,
  };
}

async function collectLinuxGpus(): Promise<{
  gpus: ResourceGpu[];
  nvProcVram: Map<number, number>;
}> {
  const gpus: ResourceGpu[] = [];
  const nvProcVram = new Map<number, number>();
  const coveredSlots = new Set<string>();
  await collectNvidiaGpus(gpus, nvProcVram, coveredSlots);

  try {
    const cards = (await fs.readdir("/sys/class/drm")).filter((n) => /^card\d+$/.test(n)).sort();
    for (const card of cards) {
      const gpu = await readDrmCard(card, coveredSlots);
      if (gpu) gpus.push(gpu);
    }
  } catch {
    // Ignore when /sys/class/drm is unavailable.
  }

  return { gpus, nvProcVram };
}

interface ProcOwner {
  ownerKind: "agent" | "terminal" | "script" | "paseo";
  ownerId?: string;
  ownerCwd?: string;
  ownerWorkspace?: string;
  ownerName?: string;
}

function computeSocketRates(
  ssOut: string | null,
  elapsedSec: number,
  prevSockets: Map<string, { rx: number; tx: number }>,
): {
  nextSockets: Map<string, { rx: number; tx: number }>;
  netByPid: Map<number, { rx: number; tx: number }>;
} {
  const nextSockets = new Map<string, { rx: number; tx: number }>();
  const netByPid = new Map<number, { rx: number; tx: number }>();
  if (ssOut === null) return { nextSockets, netByPid };
  const parsed = parseSsTcpOutput(ssOut);
  const computeDelta = elapsedSec > 0.05 && prevSockets.size > 0;
  for (const [key, cur] of parsed) {
    nextSockets.set(key, { rx: cur.rx, tx: cur.tx });
    if (!computeDelta) continue;
    const prev = prevSockets.get(key);
    const drx = prev ? Math.max(0, cur.rx - prev.rx) : cur.rx;
    const dtx = prev ? Math.max(0, cur.tx - prev.tx) : cur.tx;
    if (drx <= 0 && dtx <= 0) continue;
    const acc = netByPid.get(cur.pid) ?? { rx: 0, tx: 0 };
    acc.rx += drx / elapsedSec;
    acc.tx += dtx / elapsedSec;
    netByPid.set(cur.pid, acc);
  }
  return { nextSockets, netByPid };
}

function parseProcIoBytes(ioText: string | null): { readBytes: number; writeBytes: number } {
  let readBytes = 0;
  let writeBytes = 0;
  if (!ioText) return { readBytes, writeBytes };
  for (const line of ioText.split("\n")) {
    if (line.startsWith("read_bytes:")) {
      readBytes = Number(line.slice("read_bytes:".length).trim()) || 0;
    } else if (line.startsWith("write_bytes:")) {
      writeBytes = Number(line.slice("write_bytes:".length).trim()) || 0;
    }
  }
  return { readBytes, writeBytes };
}

function countInotifyWatches(fdinfo: string | null): number {
  if (!fdinfo) return 0;
  let watches = 0;
  for (const line of fdinfo.split("\n")) {
    if (line.startsWith("inotify ")) watches += 1;
  }
  return watches;
}

async function inspectLinuxProcessFds(
  pid: number,
  listeningInodes: Map<number, number>,
): Promise<{
  ports: number[];
  openFds: number;
  drmVram: number;
  inotifyInstances: number;
  inotifyWatches: number;
}> {
  const ports: number[] = [];
  let openFds = 0;
  let drmVram = 0;
  let inotifyInstances = 0;
  let inotifyWatches = 0;
  try {
    const fds = await fs.readdir(`/proc/${pid}/fd`);
    openFds = fds.length;
    for (const fd of fds.slice(0, MAX_TRACKED_FDS)) {
      const target = await fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => null);
      if (!target) continue;
      if (target.startsWith("socket:[") && target.endsWith("]")) {
        const port = listeningInodes.get(Number(target.slice(8, -1)));
        if (port !== undefined && !ports.includes(port)) ports.push(port);
      } else if (target === "anon_inode:inotify") {
        inotifyInstances += 1;
        inotifyWatches += countInotifyWatches(await readText(`/proc/${pid}/fdinfo/${fd}`));
      } else if (target.startsWith("/dev/dri/")) {
        const fdinfo = await readText(`/proc/${pid}/fdinfo/${fd}`);
        if (fdinfo) drmVram += parseDrmFdinfoVram(fdinfo);
      }
    }
  } catch {
    // Ignore transient fd errors.
  }
  ports.sort((a, b) => a - b);
  return { ports, openFds, drmVram, inotifyInstances, inotifyWatches };
}

async function collectTrackedLinuxProcess(
  pid: number,
  owner: ProcOwner,
  raw: RawProcEntry,
  ctx: {
    elapsedSec: number;
    prevTicks: Map<string, { ticks: number; readBytes: number; writeBytes: number }>;
    nextTicks: Map<string, { ticks: number; readBytes: number; writeBytes: number }>;
    listeningInodes: Map<number, number>;
    hasNetIo: boolean;
    netByPid: Map<number, { rx: number; tx: number }>;
    nvProcVram: Map<number, number>;
  },
): Promise<{ process: ResourceProcess; inotifyInstances: number; inotifyWatches: number }> {
  const [cmdBuf, ioText, fdInfo] = await Promise.all([
    fs.readFile(`/proc/${pid}/cmdline`).catch(() => null),
    readText(`/proc/${pid}/io`),
    inspectLinuxProcessFds(pid, ctx.listeningInodes),
  ]);
  const args =
    cmdBuf && cmdBuf.length > 0
      ? cmdBuf
          .toString("utf8")
          .split("\0")
          .filter((s) => s.length > 0)
          .slice(1)
          .join(" ")
          .slice(0, 240)
      : "";
  const { readBytes, writeBytes } = parseProcIoBytes(ioText);
  const key = `${pid}:${raw.started}`;
  const prev = ctx.prevTicks.get(key);
  ctx.nextTicks.set(key, { ticks: raw.ticks, readBytes, writeBytes });

  let cpu = 0;
  let diskRead = 0;
  let diskWrite = 0;
  if (prev && ctx.elapsedSec > 0.05) {
    cpu = (Math.max(0, raw.ticks - prev.ticks) / CLK_TCK / ctx.elapsedSec) * 100;
    diskRead = Math.max(0, readBytes - prev.readBytes) / ctx.elapsedSec;
    diskWrite = Math.max(0, writeBytes - prev.writeBytes) / ctx.elapsedSec;
  }

  const net = ctx.netByPid.get(pid);
  const vram = Math.max(fdInfo.drmVram, ctx.nvProcVram.get(pid) ?? 0);
  return {
    inotifyInstances: fdInfo.inotifyInstances,
    inotifyWatches: fdInfo.inotifyWatches,
    process: {
      pid,
      parent: raw.parent,
      started: raw.started,
      name: raw.name,
      args,
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      ownerCwd: owner.ownerCwd,
      ownerWorkspace: owner.ownerWorkspace,
      ownerName: owner.ownerName,
      cpu: Math.round(cpu * 10) / 10,
      memory: raw.rssBytes,
      diskRead: Math.round(diskRead),
      diskWrite: Math.round(diskWrite),
      netRx: ctx.hasNetIo ? Math.round(net?.rx ?? 0) : undefined,
      netTx: ctx.hasNetIo ? Math.round(net?.tx ?? 0) : undefined,
      vram: vram > 0 ? vram : undefined,
      threads: raw.threads > 0 ? raw.threads : undefined,
      openFds: fdInfo.openFds > 0 ? fdInfo.openFds : undefined,
      listeningPorts: fdInfo.ports.length > 0 ? fdInfo.ports : undefined,
    },
  };
}

async function resolveLinuxOwners(
  rawByPid: Map<number, RawProcEntry>,
): Promise<Map<number, ProcOwner>> {
  const descendants = new Set<number>([process.pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, info] of rawByPid) {
      if (!descendants.has(pid) && descendants.has(info.parent)) {
        descendants.add(pid);
        grew = true;
      }
    }
  }

  const ownerByPid = new Map<number, ProcOwner>();
  await Promise.all(
    Array.from(rawByPid.keys()).map(async (pid) => {
      try {
        const owner = parseOwnerFromEnv(await fs.readFile(`/proc/${pid}/environ`));
        if (owner) {
          ownerByPid.set(pid, owner);
          return;
        }
      } catch {
        // EACCES for other users' PIDs; skip silently.
      }
      if (descendants.has(pid)) ownerByPid.set(pid, { ownerKind: "paseo" });
    }),
  );

  for (const pid of ownerByPid.keys()) {
    if (ownerByPid.get(pid)?.ownerKind !== "paseo") continue;
    let cur = rawByPid.get(pid)?.parent;
    let hops = 0;
    while (cur && hops < 32) {
      const parentOwner = ownerByPid.get(cur);
      if (parentOwner && parentOwner.ownerKind !== "paseo") {
        ownerByPid.set(pid, parentOwner);
        break;
      }
      cur = rawByPid.get(cur)?.parent;
      hops += 1;
    }
  }
  return ownerByPid;
}

async function collectLinuxProcesses(
  elapsedSec: number,
  prevTicks: Map<string, { ticks: number; readBytes: number; writeBytes: number }>,
  prevSockets: Map<string, { rx: number; tx: number }>,
  nvProcVram: Map<number, number>,
): Promise<{
  processes: ResourceProcess[];
  nextTicks: Map<string, { ticks: number; readBytes: number; writeBytes: number }>;
  nextSockets: Map<string, { rx: number; tx: number }>;
  hasNetIo: boolean;
  inotifyInstances: number;
  inotifyWatches: number;
}> {
  const nextTicks = new Map<string, { ticks: number; readBytes: number; writeBytes: number }>();
  let entries: string[];
  try {
    entries = await fs.readdir("/proc");
  } catch {
    return {
      processes: [],
      nextTicks,
      nextSockets: new Map(),
      hasNetIo: false,
      inotifyInstances: 0,
      inotifyWatches: 0,
    };
  }

  const rawByPid = new Map<number, RawProcEntry>();
  const pids = entries.filter((e) => /^\d+$/.test(e)).map(Number);
  await Promise.all(
    pids.map(async (pid) => {
      const stat = await readText(`/proc/${pid}/stat`);
      const parsed = stat ? parseProcStat(pid, stat) : null;
      if (parsed) rawByPid.set(pid, parsed);
    }),
  );

  const [tcp4, tcp6, ssOut, ownerByPid] = await Promise.all([
    readText("/proc/net/tcp"),
    readText("/proc/net/tcp6"),
    runCmd("ss", ["-Htinp"], 400),
    resolveLinuxOwners(rawByPid),
  ]);
  const listeningInodes = new Map<number, number>();
  for (const text of [tcp4, tcp6]) {
    if (!text) continue;
    for (const [inode, port] of parseListeningTcpText(text)) listeningInodes.set(inode, port);
  }

  const hasNetIo = ssOut !== null;
  const { nextSockets, netByPid } = computeSocketRates(ssOut, elapsedSec, prevSockets);
  const results = await Promise.all(
    Array.from(ownerByPid.entries()).map(async ([pid, owner]) => {
      const raw = rawByPid.get(pid);
      if (!raw) return null;
      return collectTrackedLinuxProcess(pid, owner, raw, {
        elapsedSec,
        prevTicks,
        nextTicks,
        listeningInodes,
        hasNetIo,
        netByPid,
        nvProcVram,
      });
    }),
  );

  let inotifyInstances = 0;
  let inotifyWatches = 0;
  const processes: ResourceProcess[] = [];
  for (const item of results) {
    if (!item) continue;
    inotifyInstances += item.inotifyInstances;
    inotifyWatches += item.inotifyWatches;
    processes.push(item.process);
  }
  return { processes, nextTicks, nextSockets, hasNetIo, inotifyInstances, inotifyWatches };
}

function computeNetRates(
  curNet: Map<string, { rx: number; tx: number }>,
  prev: PrevSampleState | null,
  elapsedSec: number,
): { netIfaces: ResourceNetIface[]; netTotalRxBps: number; netTotalTxBps: number } {
  const netIfaces: ResourceNetIface[] = [];
  let netTotalRxBps = 0;
  let netTotalTxBps = 0;
  if (!prev || elapsedSec <= 0.05) return { netIfaces, netTotalRxBps, netTotalTxBps };
  for (const [name, cur] of curNet) {
    const old = prev.netTotals.get(name);
    if (!old) continue;
    const rxBps = Math.round(Math.max(0, cur.rx - old.rx) / elapsedSec);
    const txBps = Math.round(Math.max(0, cur.tx - old.tx) / elapsedSec);
    netTotalRxBps += rxBps;
    netTotalTxBps += txBps;
    netIfaces.push({ name, rxBps, txBps });
  }
  netIfaces.sort((a, b) => b.rxBps + b.txBps - (a.rxBps + a.txBps));
  return { netIfaces, netTotalRxBps, netTotalTxBps };
}

function collectMacProcesses(
  psOut: string,
  envOwners: Map<number, ProcOwner>,
  listenPorts: Map<number, number[]>,
): ResourceProcess[] {
  const all = parseMacPsOutput(psOut);
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const tracked = new Set<number>([process.pid, ...envOwners.keys()]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of all) {
      if (!tracked.has(p.pid) && tracked.has(p.parent)) {
        tracked.add(p.pid);
        grew = true;
      }
    }
  }
  const ownerFor = (pid: number): ProcOwner => {
    let cur: number | undefined = pid;
    let hops = 0;
    while (cur && hops < 32) {
      const own = envOwners.get(cur);
      if (own) return own;
      cur = byPid.get(cur)?.parent;
      hops += 1;
    }
    return { ownerKind: "paseo" };
  };
  const processes: ResourceProcess[] = [];
  for (const pid of tracked) {
    const p = byPid.get(pid);
    if (!p) continue;
    const owner = ownerFor(pid);
    const ports = listenPorts.get(pid);
    processes.push({
      pid: p.pid,
      parent: p.parent,
      started: 0,
      name: p.name,
      args: p.args,
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      ownerCwd: owner.ownerCwd,
      ownerWorkspace: owner.ownerWorkspace,
      ownerName: owner.ownerName,
      cpu: p.cpu,
      memory: p.rssBytes,
      diskRead: 0,
      diskWrite: 0,
      listeningPorts: ports && ports.length > 0 ? ports : undefined,
    });
  }
  return processes;
}

async function collectMacPlatformData(): Promise<{
  swapTotal: number;
  swapUsed: number;
  gpus: ResourceGpu[];
  curNet: Map<string, { rx: number; tx: number }>;
  processes: ResourceProcess[];
}> {
  const [swapOut, netOut, psOut, psEnvOut, lsofOut, ioregOut] = await Promise.all([
    runCmd("sysctl", ["-n", "vm.swapusage"]),
    runCmd("netstat", ["-ibn"]),
    runCmd("ps", ["-eo", "pid=,ppid=,pcpu=,rss=,args="]),
    runCmd("ps", ["eww", "-o", "pid=,command="]),
    runCmd("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn"], 600),
    runCmd("ioreg", ["-r", "-c", "IOAccelerator", "-d", "1"]),
  ]);
  const sw = swapOut ? parseMacSwapUsage(swapOut) : { total: 0, used: 0 };
  const curNet = netOut
    ? parseMacNetstatIbn(netOut)
    : new Map<string, { rx: number; tx: number }>();
  const gpus = ioregOut ? parseMacIoregGpu(ioregOut) : [];
  const envOwners = psEnvOut ? parseMacPsEnvOutput(psEnvOut) : new Map<number, ProcOwner>();
  const listenPorts = lsofOut ? parseLsofListeningPorts(lsofOut) : new Map<number, number[]>();
  const processes = psOut ? collectMacProcesses(psOut, envOwners, listenPorts) : [];
  return { swapTotal: sw.total, swapUsed: sw.used, gpus, curNet, processes };
}

interface WinPsProc {
  ProcessId: number;
  ParentProcessId: number;
  Name?: string;
  CommandLine?: string;
  WorkingSetSize?: number;
  ThreadCount?: number;
}

interface WinPsNet {
  Name?: string;
  ReceivedBytes?: number;
  SentBytes?: number;
}

function collectWinDescendants(procList: WinPsProc[]): ResourceProcess[] {
  const descendants = new Set<number>([process.pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procList) {
      if (!descendants.has(p.ProcessId) && descendants.has(p.ParentProcessId)) {
        descendants.add(p.ProcessId);
        grew = true;
      }
    }
  }
  const processes: ResourceProcess[] = [];
  for (const p of procList) {
    if (!descendants.has(p.ProcessId)) continue;
    processes.push({
      pid: p.ProcessId,
      parent: p.ParentProcessId,
      started: 0,
      name: p.Name || "process",
      args: (p.CommandLine || "").slice(0, 240),
      ownerKind: "paseo",
      cpu: 0,
      memory: Number(p.WorkingSetSize) || 0,
      diskRead: 0,
      diskWrite: 0,
      threads: Number(p.ThreadCount) || undefined,
    });
  }
  return processes;
}

async function collectWindowsPlatformData(): Promise<{
  swapTotal: number;
  swapUsed: number;
  gpus: ResourceGpu[];
  curNet: Map<string, { rx: number; tx: number }>;
  processes: ResourceProcess[];
}> {
  const curNet = new Map<string, { rx: number; tx: number }>();
  const psScript = [
    "$os = Get-CimInstance Win32_OperatingSystem;",
    "$swapTotal = ($os.TotalVirtualMemorySize - $os.TotalVisibleMemorySize) * 1024;",
    "$swapFree = ($os.FreeVirtualMemory - $os.FreePhysicalMemory) * 1024;",
    "$procs = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,ThreadCount;",
    "$net = Get-NetAdapterStatistics -ErrorAction SilentlyContinue | Select-Object Name,ReceivedBytes,SentBytes;",
    "@{swapTotal=[math]::Max(0,$swapTotal);swapUsed=[math]::Max(0,$swapTotal-$swapFree);procs=$procs;net=$net} | ConvertTo-Json -Depth 3 -Compress",
  ].join(" ");
  const raw = await runCmd(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    2000,
  );
  if (!raw) return { swapTotal: 0, swapUsed: 0, gpus: [], curNet, processes: [] };
  try {
    const parsed = JSON.parse(raw) as {
      swapTotal?: number;
      swapUsed?: number;
      procs?: WinPsProc[];
      net?: WinPsNet | WinPsNet[];
    };
    let netList: WinPsNet[] = [];
    if (Array.isArray(parsed.net)) netList = parsed.net;
    else if (parsed.net) netList = [parsed.net];
    for (const n of netList) {
      if (n?.Name) {
        curNet.set(n.Name, {
          rx: Number(n.ReceivedBytes) || 0,
          tx: Number(n.SentBytes) || 0,
        });
      }
    }
    const procList = Array.isArray(parsed.procs) ? parsed.procs : [];
    return {
      swapTotal: Number(parsed.swapTotal) || 0,
      swapUsed: Number(parsed.swapUsed) || 0,
      gpus: [],
      curNet,
      processes: collectWinDescendants(procList),
    };
  } catch {
    return { swapTotal: 0, swapUsed: 0, gpus: [], curNet, processes: [] };
  }
}

async function collectNonLinuxSnapshot(
  platform: string,
  hostname: string,
  nowMs: number,
  cores: number,
  elapsedSec: number,
  prev: PrevSampleState | null,
): Promise<ResourcesSnapshot> {
  const totalMemory = os.totalmem();
  const availableMemory = os.freemem();
  const homeRoot = path.parse(os.homedir()).root || "/";
  const rootStat = await statfsWithTimeout(homeRoot);
  const mounts: ResourceMount[] = rootStat
    ? [
        {
          mountPoint: homeRoot,
          fstype: platform,
          source: "local",
          readOnly: false,
          totalBytes: rootStat.total,
          availBytes: rootStat.avail,
          usedBytes: Math.max(0, rootStat.total - rootStat.avail),
          filesTotal: rootStat.filesTotal,
          filesFree: rootStat.filesFree,
        },
      ]
    : [];

  let data: {
    swapTotal: number;
    swapUsed: number;
    gpus: ResourceGpu[];
    curNet: Map<string, { rx: number; tx: number }>;
    processes: ResourceProcess[];
  } = { swapTotal: 0, swapUsed: 0, gpus: [], curNet: new Map(), processes: [] };

  if (platform === "darwin") {
    data = await collectMacPlatformData();
  } else if (platform === "win32") {
    data = await collectWindowsPlatformData();
  }

  const { netIfaces, netTotalRxBps, netTotalTxBps } = computeNetRates(
    data.curNet,
    prev,
    elapsedSec,
  );
  const processes =
    data.processes.length > 0
      ? data.processes
      : [
          {
            pid: process.pid,
            parent: process.ppid,
            started: 0,
            name: "paseo",
            args: process.argv.slice(1).join(" ").slice(0, 200),
            ownerKind: "paseo" as const,
            cpu: 0,
            memory: process.memoryUsage().rss,
            diskRead: 0,
            diskWrite: 0,
          },
        ];

  prevState = {
    sampledAtMs: nowMs,
    procTicks: new Map(),
    procSockets: new Map(),
    netTotals: data.curNet,
    oomKills: null,
  };

  return {
    hostname,
    platform,
    sampledAtMs: nowMs,
    cores,
    totalMemory,
    availableMemory,
    swapTotal: data.swapTotal,
    swapUsed: data.swapUsed,
    zramOrigBytes: 0,
    zramComprBytes: 0,
    zramCount: 0,
    oomKillsDelta: 0,
    dirtyBytes: 0,
    writebackBytes: 0,
    pageCacheBytes: 0,
    diskTotal: rootStat?.total ?? null,
    diskFree: rootStat?.avail ?? null,
    inotifyInstances: 0,
    inotifyWatches: 0,
    inotifyMaxWatches: 0,
    inotifyMaxInstances: 0,
    psiCpu: null,
    psiMem: null,
    psiIo: null,
    netTotalRxBps,
    netTotalTxBps,
    netIfaces: netIfaces.slice(0, 8),
    gpus: data.gpus.length > 0 ? data.gpus : undefined,
    nvme: [],
    mounts,
    processes,
  };
}

function defaultMeminfo(): ReturnType<typeof parseMeminfo> {
  return {
    total: os.totalmem(),
    avail: os.freemem(),
    swapTotal: 0,
    swapFree: 0,
    dirty: 0,
    writeback: 0,
    cached: 0,
  };
}

async function collectLinuxFs(includeFs: boolean): Promise<{
  zram: { orig: number; compr: number; count: number };
  nvme: ResourceNvme[];
  mounts: ResourceMount[];
}> {
  if (!includeFs) {
    return { zram: { orig: 0, compr: 0, count: 0 }, nvme: [], mounts: [] };
  }
  const [zram, nvme, mounts] = await Promise.all([
    collectZram(),
    collectNvme(),
    collectMountsLinux(),
  ]);
  return { zram, nvme, mounts };
}

async function collectLinuxPsi(): Promise<{
  psiCpu: ResourcePsi | null;
  psiMem: ResourcePsi | null;
  psiIo: ResourcePsi | null;
}> {
  const [cpuText, memText, ioText] = await Promise.all([
    readText("/proc/pressure/cpu"),
    readText("/proc/pressure/memory"),
    readText("/proc/pressure/io"),
  ]);
  return {
    psiCpu: cpuText ? parsePsiText(cpuText) : null,
    psiMem: memText ? parsePsiText(memText) : null,
    psiIo: ioText ? parsePsiText(ioText) : null,
  };
}

function parseSysctlCount(raw: string | null): number {
  return Number(raw?.trim() ?? 0) || 0;
}

async function collectLinuxSnapshot(
  hostname: string,
  nowMs: number,
  cores: number,
  elapsedSec: number,
  prev: PrevSampleState | null,
  includeFs: boolean,
): Promise<ResourcesSnapshot> {
  const gpuData = await collectLinuxGpus();
  const [
    memText,
    vmstatText,
    psi,
    netDevText,
    maxWatchesText,
    maxInstText,
    homeStat,
    fsData,
    procData,
  ] = await Promise.all([
    readText("/proc/meminfo"),
    readText("/proc/vmstat"),
    collectLinuxPsi(),
    readText("/proc/net/dev"),
    readText("/proc/sys/fs/inotify/max_user_watches"),
    readText("/proc/sys/fs/inotify/max_user_instances"),
    statfsWithTimeout(os.homedir()),
    collectLinuxFs(includeFs),
    collectLinuxProcesses(
      elapsedSec,
      prev?.procTicks ?? new Map(),
      prev?.procSockets ?? new Map(),
      gpuData.nvProcVram,
    ),
  ]);

  const mem = memText ? parseMeminfo(memText) : defaultMeminfo();
  const curOom = vmstatText ? parseOomKills(vmstatText) : null;
  const prevOom = prev?.oomKills;
  const oomKillsDelta =
    curOom !== null && prevOom !== null && prevOom !== undefined
      ? Math.max(0, curOom - prevOom)
      : 0;
  const curNet = netDevText
    ? parseNetDevText(netDevText)
    : new Map<string, { rx: number; tx: number }>();
  const { netIfaces, netTotalRxBps, netTotalTxBps } = computeNetRates(curNet, prev, elapsedSec);

  prevState = {
    sampledAtMs: nowMs,
    procTicks: procData.nextTicks,
    procSockets: procData.nextSockets,
    netTotals: curNet,
    oomKills: curOom,
  };

  return {
    hostname,
    platform: "linux",
    sampledAtMs: nowMs,
    cores,
    totalMemory: mem.total,
    availableMemory: mem.avail,
    swapTotal: mem.swapTotal,
    swapUsed: Math.max(0, mem.swapTotal - mem.swapFree),
    zramOrigBytes: fsData.zram.orig,
    zramComprBytes: fsData.zram.compr,
    zramCount: fsData.zram.count,
    oomKillsDelta,
    dirtyBytes: mem.dirty,
    writebackBytes: mem.writeback,
    pageCacheBytes: mem.cached,
    diskTotal: homeStat?.total ?? null,
    diskFree: homeStat?.avail ?? null,
    inotifyInstances: procData.inotifyInstances,
    inotifyWatches: procData.inotifyWatches,
    inotifyMaxWatches: parseSysctlCount(maxWatchesText),
    inotifyMaxInstances: parseSysctlCount(maxInstText),
    psiCpu: psi.psiCpu,
    psiMem: psi.psiMem,
    psiIo: psi.psiIo,
    netTotalRxBps,
    netTotalTxBps,
    netIfaces: netIfaces.slice(0, 8),
    hasNetIo: procData.hasNetIo || undefined,
    gpus: gpuData.gpus.length > 0 ? gpuData.gpus : undefined,
    nvme: fsData.nvme,
    mounts: fsData.mounts,
    processes: procData.processes,
  };
}

export async function collectHostResourcesSnapshot(includeFs = true): Promise<ResourcesSnapshot> {
  const nowMs = Date.now();
  const hostname = os.hostname();
  const platform = process.platform;
  const cores = Math.max(1, os.cpus().length);

  const prev = prevState && nowMs - prevState.sampledAtMs <= 30_000 ? prevState : null;
  const elapsedSec = prev ? Math.max(0.1, (nowMs - prev.sampledAtMs) / 1000) : 0;

  if (platform !== "linux") {
    return collectNonLinuxSnapshot(platform, hostname, nowMs, cores, elapsedSec, prev);
  }
  return collectLinuxSnapshot(hostname, nowMs, cores, elapsedSec, prev, includeFs);
}
