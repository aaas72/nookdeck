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

async function isIntelCard(fs: DrmFs, cardDir: string): Promise<{ intel: boolean; uevent?: string }> {
  const vendor = (await safeReadText(fs, `${cardDir}/device/vendor`))?.trim().toLowerCase();
  if (vendor) return { intel: vendor === "0x8086" };
  const uevent = await safeReadText(fs, `${cardDir}/device/uevent`);
  return { intel: parsePciId(uevent ?? "")?.vendor === "8086", uevent };
}

async function discoverResidencyPaths(fs: DrmFs, cardDir: string): Promise<string[]> {
  const devDir = `${cardDir}/device`;
  const tiles = (await safeReaddir(fs, devDir)).filter((e) => /^tile\d+$/.test(e)).sort(numSort("tile"));
  const xePaths: string[] = [];
  for (const tile of tiles) {
    const gts = (await safeReaddir(fs, `${devDir}/${tile}`)).filter((e) => /^gt\d+$/.test(e)).sort(numSort("gt"));
    for (const gt of gts) {
      const p = `${devDir}/${tile}/${gt}/gtidle/idle_residency_ms`;
      if ((await safeReadText(fs, p)) !== undefined) xePaths.push(p);
    }
  }
  if (xePaths.length) return xePaths;

  const gtRoot = `${cardDir}/gt`;
  const gts = (await safeReaddir(fs, gtRoot)).filter((e) => /^gt\d+$/.test(e)).sort(numSort("gt"));
  const multiGtPaths: string[] = [];
  for (const gt of gts) {
    const enabled = await safeReadText(fs, `${gtRoot}/${gt}/rc6_enable`);
    if (enabled !== undefined && enabled.trim() === "0") continue;
    const p = `${gtRoot}/${gt}/rc6_residency_ms`;
    if ((await safeReadText(fs, p)) !== undefined) multiGtPaths.push(p);
  }
  if (multiGtPaths.length) return multiGtPaths;

  const legacyEnabled = await safeReadText(fs, `${cardDir}/power/rc6_enable`);
  if (legacyEnabled !== undefined && legacyEnabled.trim() === "0") return [];
  const legacyPath = `${cardDir}/power/rc6_residency_ms`;
  return (await safeReadText(fs, legacyPath)) !== undefined ? [legacyPath] : [];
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
  residencyPaths: string[];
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

  async function loadPciIds(): Promise<string | undefined> {
    for (const p of pciIdsPaths) {
      const txt = await safeReadText(fs, p);
      if (txt !== undefined) return txt;
    }
    return undefined;
  }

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
      const check = await isIntelCard(fs, dir);
      if (!check.intel) continue;

      const residencyPaths = await discoverResidencyPaths(fs, dir);
      if (!residencyPaths.length) continue;

      const uevent = check.uevent ?? (await safeReadText(fs, `${dir}/device/uevent`));
      const pci = uevent ? parsePciId(uevent) : undefined;
      if (pci && !pciIdsLoaded) {
        pciIdsLoaded = true;
        pciIdsText = await loadPciIds();
      }
      const rawName = pci && pciIdsText ? lookupPciDeviceName(pciIdsText, pci.vendor, pci.device) : undefined;
      cards.push({ dir, name: formatIntelGpuName(rawName), residencyPaths });
    }
    return cards;
  }

  async function takeSample(cards: IntelCard[]) {
    const at = now();
    const readings = await Promise.all(
      cards.map((c) => Promise.all(c.residencyPaths.map((p) => readCounter(fs, p)))),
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
      for (let j = 0; j < cards[i]!.residencyPaths.length; j++) {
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
