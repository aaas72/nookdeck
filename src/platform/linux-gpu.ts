import { readdir, readFile } from "node:fs/promises";
import { cleanGpu, type GpuStats } from "../stats";

export interface DrmFs {
  readdir(path: string): Promise<string[]>;
  readText(path: string): Promise<string>;
}

export interface IntelGpuDeps {
  fs?: DrmFs;
  drmRoot?: string;
  pciIdsPaths?: string[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  sampleMs?: number;
}

const DEFAULT_DRM_ROOT = "/sys/class/drm";
const DEFAULT_PCI_IDS = ["/usr/share/misc/pci.ids", "/usr/share/hwdata/pci.ids"];
const DEFAULT_SAMPLE_MS = 100;

const defaultFs: DrmFs = {
  readdir: (p) => readdir(p),
  readText: (p) => readFile(p, "utf8"),
};

export function parsePciId(uevent: string): { vendor: string; device: string } | undefined {
  const m = /^PCI_ID=([0-9a-f]+):([0-9a-f]+)[ \t\r]*$/im.exec(uevent);
  return m ? { vendor: m[1]!.toLowerCase(), device: m[2]!.toLowerCase() } : undefined;
}

export function lookupPciDeviceName(pciIdsText: string, vendor: string, device: string): string | undefined {
  const v = vendor.trim().toLowerCase();
  const d = device.trim().toLowerCase();
  if (!v || !d) return undefined;
  let inVendor = false;
  for (const line of pciIdsText.split(/\r?\n/)) {
    if (!inVendor) {
      const m = /^([0-9a-f]+)\s+/i.exec(line);
      if (m && m[1]!.toLowerCase() === v) inVendor = true;
      continue;
    }
    if (/^[^#\s]/.test(line)) break;
    const m = /^\t([0-9a-f]+)\s+(.*)$/i.exec(line);
    if (m && m[1]!.toLowerCase() === d) {
      const name = m[2]!.trim();
      return name || undefined;
    }
  }
  return undefined;
}

export function formatIntelGpuName(rawDeviceName: string | undefined): string {
  const raw = rawDeviceName?.trim();
  if (!raw) return "Intel GPU";
  const bracket = /\[([^\]]+)\]/.exec(raw)?.[1]?.trim();
  const name = bracket || raw;
  return /^intel/i.test(name) ? name : `Intel ${name}`;
}

export function formatAmdGpuName(rawDeviceName: string | undefined): string {
  const raw = rawDeviceName?.trim();
  if (!raw) return "AMD GPU";
  const bracket = /\[([^\]]+)\]/.exec(raw)?.[1]?.trim();
  const name = bracket || raw;
  return /^(amd|ati)\b/i.test(name) ? name : `AMD ${name}`;
}

export function residencyUtil(prevMs: number, curMs: number, elapsedMs: number): number | undefined {
  if (!Number.isFinite(prevMs) || !Number.isFinite(curMs) || !Number.isFinite(elapsedMs)) return undefined;
  if (elapsedMs <= 0 || curMs < prevMs) return undefined;
  return Math.round(Math.min(100, Math.max(0, 100 * (1 - (curMs - prevMs) / elapsedMs))) * 10) / 10;
}

export function parseHwmonTemp(text: string): number | undefined {
  const s = text.trim();
  if (!s) return undefined;
  const c = Number(s) / 1000;
  return Number.isFinite(c) && c > 0 && c < 150 ? c : undefined;
}

const numSort = (prefix: string) => (a: string, b: string) =>
  Number(a.slice(prefix.length)) - Number(b.slice(prefix.length));

async function safeReaddir(fs: DrmFs, path: string): Promise<string[]> {
  try { return await fs.readdir(path); } catch { return []; }
}

async function safeReadText(fs: DrmFs, path: string): Promise<string | undefined> {
  try { return await fs.readText(path); } catch { return undefined; }
}

async function readCounter(fs: DrmFs, path: string): Promise<number | undefined> {
  const txt = await safeReadText(fs, path);
  if (txt === undefined) return undefined;
  const s = txt.trim();
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

async function cardVendor(fs: DrmFs, cardDir: string): Promise<{ vendor?: string; uevent?: string }> {
  const raw = (await safeReadText(fs, `${cardDir}/device/vendor`))?.trim().toLowerCase();
  if (raw) return { vendor: raw.replace(/^0x/, "") };
  const uevent = await safeReadText(fs, `${cardDir}/device/uevent`);
  return { vendor: parsePciId(uevent ?? "")?.vendor, uevent };
}

async function discoverRc6Group(fs: DrmFs, dir: string): Promise<string[]> {
  const group: string[] = [];
  for (const name of ["rc6_residency_ms", "rc6p_residency_ms", "rc6pp_residency_ms"]) {
    const p = `${dir}/${name}`;
    if ((await safeReadText(fs, p)) !== undefined) group.push(p);
  }
  return group;
}

/** Discovers per-GT residency counter groups. Each group is summed to get that GT's total idle ms. */
async function discoverResidencyGroups(fs: DrmFs, cardDir: string): Promise<string[][]> {
  const devDir = `${cardDir}/device`;
  const tiles = (await safeReaddir(fs, devDir)).filter((e) => /^tile\d+$/.test(e)).sort(numSort("tile"));
  const xeGroups: string[][] = [];
  for (const tile of tiles) {
    const gts = (await safeReaddir(fs, `${devDir}/${tile}`)).filter((e) => /^gt\d+$/.test(e)).sort(numSort("gt"));
    for (const gt of gts) {
      const p = `${devDir}/${tile}/${gt}/gtidle/idle_residency_ms`;
      if ((await safeReadText(fs, p)) !== undefined) xeGroups.push([p]);
    }
  }
  if (xeGroups.length) return xeGroups;

  const gtRoot = `${cardDir}/gt`;
  const gts = (await safeReaddir(fs, gtRoot)).filter((e) => /^gt\d+$/.test(e)).sort(numSort("gt"));
  if (gts.length) {
    const multiGtGroups: string[][] = [];
    for (const gt of gts) {
      const enabled = await safeReadText(fs, `${gtRoot}/${gt}/rc6_enable`);
      if (enabled !== undefined && enabled.trim() === "0") continue;
      const group = await discoverRc6Group(fs, `${gtRoot}/${gt}`);
      if (group.length) multiGtGroups.push(group);
    }
    return multiGtGroups;
  }

  const legacyEnabled = await safeReadText(fs, `${cardDir}/power/rc6_enable`);
  if (legacyEnabled !== undefined && legacyEnabled.trim() === "0") return [];
  const legacyGroup = await discoverRc6Group(fs, `${cardDir}/power`);
  return legacyGroup.length ? [legacyGroup] : [];
}

async function readCardTemp(fs: DrmFs, cardDir: string): Promise<number | undefined> {
  const hwmonRoot = `${cardDir}/device/hwmon`;
  const hwmons = (await safeReaddir(fs, hwmonRoot))
    .filter((e) => /^hwmon/.test(e))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const hw of hwmons) {
    const hwDir = `${hwmonRoot}/${hw}`;
    const temps = (await safeReaddir(fs, hwDir))
      .filter((e) => /^temp.*_input$/.test(e))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const f of temps) {
      const txt = await safeReadText(fs, `${hwDir}/${f}`);
      const temp = txt !== undefined ? parseHwmonTemp(txt) : undefined;
      if (temp !== undefined) return temp;
    }
  }
  return undefined;
}

interface IntelCard {
  dir: string;
  name: string;
  residencyGroups: string[][];
}

interface AmdCard {
  dir: string;
  name: string;
  busyPath: string;
}

async function loadPciIdsText(fs: DrmFs, pciIdsPaths: string[]): Promise<string | undefined> {
  for (const p of pciIdsPaths) {
    const txt = await safeReadText(fs, p);
    if (txt !== undefined) return txt;
  }
  return undefined;
}

async function readGroupSum(fs: DrmFs, group: string[]): Promise<number | undefined> {
  let sum = 0;
  for (const p of group) {
    const v = await readCounter(fs, p);
    if (v === undefined) return undefined;
    sum += v;
  }
  return sum;
}

export function createIntelGpuReader(deps: IntelGpuDeps = {}): () => Promise<GpuStats | undefined> {
  const fs = deps.fs ?? defaultFs;
  const drmRoot = deps.drmRoot ?? DEFAULT_DRM_ROOT;
  const pciIdsPaths = deps.pciIdsPaths ?? DEFAULT_PCI_IDS;
  const now = deps.now ?? (() => performance.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sampleMs = deps.sampleMs ?? DEFAULT_SAMPLE_MS;

  let cardsPromise: Promise<IntelCard[]> | undefined;
  let prev: { at: number; readings: (number | undefined)[][] } | undefined;

  async function discoverCards(): Promise<IntelCard[]> {
    const cardNames = (await safeReaddir(fs, drmRoot))
      .filter((e) => /^card\d+$/.test(e))
      .sort(numSort("card"));
    if (!cardNames.length) return [];

    let pciIdsLoaded = false;
    let pciIdsText: string | undefined;
    const cards: IntelCard[] = [];

    for (const card of cardNames) {
      const dir = `${drmRoot}/${card}`;
      const check = await cardVendor(fs, dir);
      if (check.vendor !== "8086") continue;

      const residencyGroups = await discoverResidencyGroups(fs, dir);
      if (!residencyGroups.length) continue;

      const uevent = check.uevent ?? (await safeReadText(fs, `${dir}/device/uevent`));
      const pci = uevent ? parsePciId(uevent) : undefined;
      if (pci && !pciIdsLoaded) {
        pciIdsLoaded = true;
        pciIdsText = await loadPciIdsText(fs, pciIdsPaths);
      }
      const rawName = pci && pciIdsText ? lookupPciDeviceName(pciIdsText, pci.vendor, pci.device) : undefined;
      cards.push({ dir, name: formatIntelGpuName(rawName), residencyGroups });
    }
    return cards;
  }

  async function takeSample(cards: IntelCard[]) {
    const at = now();
    const readings = await Promise.all(
      cards.map((c) => Promise.all(c.residencyGroups.map((g) => readGroupSum(fs, g)))),
    );
    return { at, readings };
  }

  return async () => {
    const cards = await (cardsPromise ??= discoverCards());
    if (!cards.length) return undefined;

    if (!prev) {
      prev = await takeSample(cards);
      await sleep(sampleMs);
    }

    const cur = await takeSample(cards);
    const elapsedMs = cur.at - prev.at;
    const baseline = prev;
    prev = cur;

    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return undefined;

    let best: { card: IntelCard; util: number } | undefined;
    for (let i = 0; i < cards.length; i++) {
      let cardUtil: number | undefined;
      for (let j = 0; j < cards[i]!.residencyGroups.length; j++) {
        const p = baseline.readings[i]?.[j];
        const c = cur.readings[i]?.[j];
        if (p === undefined || c === undefined) continue;
        const u = residencyUtil(p, c, elapsedMs);
        if (u === undefined) continue;
        cardUtil = cardUtil === undefined ? u : Math.max(cardUtil, u);
      }
      if (cardUtil !== undefined && (!best || cardUtil > best.util)) {
        best = { card: cards[i]!, util: cardUtil };
      }
    }

    if (!best) return undefined;
    const temp = await readCardTemp(fs, best.card.dir);
    return cleanGpu({ util: best.util, name: best.card.name, ...(temp !== undefined ? { temp } : {}) });
  };
}

/** Reads AMD GPU utilization, VRAM and temperature from Linux amdgpu DRM sysfs (no subprocesses, zero sleep). */
export function createAmdGpuReader(deps: Pick<IntelGpuDeps, "fs" | "drmRoot" | "pciIdsPaths"> = {}): () => Promise<GpuStats | undefined> {
  const fs = deps.fs ?? defaultFs;
  const drmRoot = deps.drmRoot ?? DEFAULT_DRM_ROOT;
  const pciIdsPaths = deps.pciIdsPaths ?? DEFAULT_PCI_IDS;
  let cardsPromise: Promise<AmdCard[]> | undefined;

  async function discoverCards(): Promise<AmdCard[]> {
    const cardNames = (await safeReaddir(fs, drmRoot))
      .filter((e) => /^card\d+$/.test(e))
      .sort(numSort("card"));
    if (!cardNames.length) return [];

    let pciIdsLoaded = false;
    let pciIdsText: string | undefined;
    const cards: AmdCard[] = [];

    for (const card of cardNames) {
      const dir = `${drmRoot}/${card}`;
      const check = await cardVendor(fs, dir);
      if (check.vendor !== "1002") continue;
      const busyPath = `${dir}/device/gpu_busy_percent`;
      if ((await safeReadText(fs, busyPath)) === undefined) continue;

      const uevent = check.uevent ?? (await safeReadText(fs, `${dir}/device/uevent`));
      const pci = uevent ? parsePciId(uevent) : undefined;
      if (pci && !pciIdsLoaded) {
        pciIdsLoaded = true;
        pciIdsText = await loadPciIdsText(fs, pciIdsPaths);
      }
      const rawName = pci && pciIdsText ? lookupPciDeviceName(pciIdsText, pci.vendor, pci.device) : undefined;
      cards.push({ dir, name: formatAmdGpuName(rawName), busyPath });
    }
    return cards;
  }

  return async () => {
    const cards = await (cardsPromise ??= discoverCards());
    if (!cards.length) return undefined;

    let best: { card: AmdCard; util: number } | undefined;
    for (const card of cards) {
      const util = await readCounter(fs, card.busyPath);
      if (util === undefined) continue;
      if (!best || util > best.util) best = { card, util };
    }
    if (!best) return undefined;
    const [memUsed, memTotal, temp] = await Promise.all([
      readCounter(fs, `${best.card.dir}/device/mem_info_vram_used`),
      readCounter(fs, `${best.card.dir}/device/mem_info_vram_total`),
      readCardTemp(fs, best.card.dir),
    ]);
    return cleanGpu({
      util: best.util,
      name: best.card.name,
      ...(memUsed !== undefined ? { memUsed } : {}),
      ...(memTotal !== undefined ? { memTotal } : {}),
      ...(temp !== undefined ? { temp } : {}),
    });
  };
}

/** Combined Linux DRM reader: checks both AMD (amdgpu) and Intel (xe/i915) cards and returns the busiest GPU. */
export function createLinuxDrmGpuReader(deps: IntelGpuDeps = {}): () => Promise<GpuStats | undefined> {
  const readAmd = createAmdGpuReader(deps);
  const readIntel = createIntelGpuReader(deps);
  return async () => {
    const [amd, intel] = await Promise.all([readAmd(), readIntel()]);
    if (amd && intel) return amd.util >= intel.util ? amd : intel;
    return amd ?? intel;
  };
}
