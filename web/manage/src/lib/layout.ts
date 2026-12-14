import { getPlatform, hotkeyText, type Platform } from "@/lib/platform";
import { pageMove, pageResize } from "@shared/reflow";
import { t } from "@/lib/i18n";
import { MAX_ROWS, MAX_COLUMNS, type Action, type ActionType, type Item, type Layout, type Page, type WidgetKind, METRIC_CHARTS_FOR, METRIC_WIDGETS, type MetricWidget } from "@/types";

export function randomId(prefix: string, taken: Set<string>): string {
  for (;;) {
    const id = `${prefix}-${Math.random().toString(36).slice(2, 7)}`;
    if (!taken.has(id)) return id;
  }
}

/** Plugin tile ids must be unique across ALL screens (the agent keys their data by tile id); other ids only per screen. */
export const isPluginTile = (it: { kind: string; widget?: string }): boolean => it.kind === "widget" && it.widget === "plugin";
export function takenIds(layout: Layout, page: Page, forItem: { kind: string; widget?: string }): Set<string> {
  return new Set((isPluginTile(forItem) ? layout.pages : [page]).flatMap((p) => p.items.map((i) => i.id)));
}

export function slug(name: string): string {
  return String(name).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\u0111/g, "d").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "page";
}

export function uniquePageId(name: string, pages: Page[]): string {
  const taken = new Set(pages.map((p) => p.id));
  const base = slug(name);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function defaultAction(type: ActionType, firstPage = ""): Action {
  switch (type) {
    case "open": return { type, target: "" };
    case "hotkey": return { type, keys: "" };
    case "type": return { type, text: "" };
    case "shell": return { type, command: "" };
    case "media": return { type, command: "playpause" };
    case "volume": return { type, command: "up" };
    case "page": return { type, page: firstPage };
    case "sound": return { type, sound: "", on: "mac", volume: 100, mode: "restart" };
    case "sound-stop": return { type };
    case "lock": return { type };
    case "wol": return { type, mac: "" };
    case "screenshot": return { type };
    case "hass": return { type, service: "" };
    case "macro": return { type, steps: [{ kind: "hotkey", keys: "" }] };
    case "plugin": return { type, plugin: "", action: "" };
    case "onair": return { type, mode: "toggle" };
    case "mic": return { type, mode: "toggle" };
    case "camera": return { type };
  }
}

// ---------- fixed grid ----------

export const GRID_PRESETS: { label: string; columns: number; rows: number }[] = [
  { label: "8×2", columns: 8, rows: 2 },
  { label: "8×3", columns: 8, rows: 3 },
  { label: "5×3 (MK.2)", columns: 5, rows: 3 },
  { label: "4×2", columns: 4, rows: 2 },
  { label: "8×4 (XL)", columns: 8, rows: 4 },
];

export interface Rect { x: number; y: number; w: number; h: number }

export const rectOf = (it: Item): Rect => ({ x: it.x ?? 0, y: it.y ?? 0, w: it.w ?? 1, h: it.h ?? 1 });
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (r: Rect, page: Pick<Page, "columns" | "rows">) =>
  r.x >= 0 && r.y >= 0 && r.w >= 1 && r.h >= 1 && r.x + r.w <= page.columns && r.y + r.h <= page.rows;

/** Items (other than `ignore`) that overlap a rectangle. */
export function itemsIn(page: Page, r: Rect, ignore?: string): Item[] {
  return page.items.filter((o) => o.id !== ignore && overlaps(rectOf(o), r));
}

export function itemAt(page: Page, x: number, y: number): Item | undefined {
  return itemsIn(page, { x, y, w: 1, h: 1 })[0];
}

/** First free cell (row by row) where a w x h tile fits. */
export function findFree(page: Page, w = 1, h = 1): { x: number; y: number } | undefined {
  for (let y = 0; y + h <= page.rows; y++) {
    for (let x = 0; x + w <= page.columns; x++) {
      if (itemsIn(page, { x, y, w, h }).length === 0) return { x, y };
    }
  }
  return undefined;
}

/** Preferred size of a widget: big for clock and now-playing, 2x1 for the metrics. */
export const WIDGET_SIZE: Record<WidgetKind, [number, number]> = {
  clock: [4, 2], nowplaying: [4, 2], cpu: [2, 1], gpu: [2, 1], memory: [2, 1], uptime: [2, 1], load: [2, 1], network: [2, 1], quota: [2, 2], sessions: [2, 3], entity: [1, 1], weather: [2, 2], value: [2, 1], notifications: [2, 2], plugin: [2, 1], onair: [2, 1],
};

/** Candidate sizes, largest first, ending with 1x1. */
const sizeChain = (kind: WidgetKind): [number, number][] => {
  const [w, h] = WIDGET_SIZE[kind];
  return [[w, h], [Math.min(w, 2), 1], [1, 1]];
};

export function newItem(kind: "button" | "widget", page: Page, at?: { x: number; y: number }, widget: WidgetKind = "clock"): Item | undefined {
  const id = randomId(kind === "widget" ? "w" : "b", new Set(page.items.map((i) => i.id)));
  if (kind === "button") {
    const cell = at && itemsIn(page, { ...at, w: 1, h: 1 }).length === 0 ? at : findFree(page);
    return cell ? { id, kind: "button", label: t("New button"), action: { type: "open", target: "" }, ...cell } : undefined;
  }
  for (const [w, h] of sizeChain(widget)) {
    const cell = at && inside({ ...at, w, h }, page) && itemsIn(page, { ...at, w, h }).length === 0 ? at : findFree(page, w, h);
    if (cell) return { id, kind: "widget", widget, ...(widget === "quota" ? { provider: "claude" as const } : {}), ...cell, ...(w > 1 || h > 1 ? { w, h } : {}) };
  }
  return undefined;
}

/** Changes a widget's kind and, when it fits, resizes it to the kind's preferred size. */
export function setWidgetKind(page: Page, id: string, widget: WidgetKind): Page {
  const items = page.items.map((i) => {
    if (i.id !== id || i.kind !== "widget") return i;
    const { provider, clock, metric, quota, entity, weather, push, plugin, ...rest } = i;
    void plugin;
    // Keep the metric options only when the new widget still allows the chosen chart (the agent rejects the rest).
    const keepMetric = metric && (METRIC_WIDGETS as readonly string[]).includes(widget) && (!metric.chart || METRIC_CHARTS_FOR[widget as MetricWidget].includes(metric.chart));
    return { ...rest, widget, ...(widget === "clock" && clock ? { clock } : {}), ...(widget === "entity" && entity ? { entity } : {}), ...(widget === "weather" && weather ? { weather } : {}), ...(widget === "value" ? { push: push ?? { key: "value" } } : {}), ...(keepMetric ? { metric } : {}), ...(widget === "quota" ? { provider: provider ?? ("claude" as const), ...(quota ? { quota } : {}) } : {}) };
  });
  let cur: Page = { ...page, items };
  // Changing the kind only takes a bigger default size when it fits without pushing anything.
  const me = cur.items.find((i) => i.id === id);
  if (!me) return cur;
  const at = rectOf(me);
  for (const [w, h] of sizeChain(widget)) {
    const r: Rect = { ...at, w, h };
    if (inside(r, cur) && itemsIn(cur, r, id).length === 0) return replace(cur, cur.items.map((i) => (i.id === id ? { ...i, w, h } : i)));
  }
  return cur;
}

export function duplicateItem(it: Item, page: Page, layout?: Layout): Item | undefined {
  const r = rectOf(it);
  const cell = findFree(page, r.w, r.h);
  if (!cell) return undefined;
  const id = randomId(it.kind === "widget" ? "w" : "b", layout ? takenIds(layout, page, it) : new Set(page.items.map((i) => i.id)));
  return { ...structuredClone(it), id, ...cell };
}

export type GridResult = { ok: true; page: Page } | { ok: false; error: string };

const replace = (page: Page, items: Item[]): Page => ({ ...page, items });

const full = () => t("The page is full, there is no room for the displaced tiles. Delete some tiles or increase the grid size.");
const reflowError = (reason: string) => (reason === "outside" ? t("This tile does not fit there (it would go outside the grid)") : full());

const area = (r: Rect) => r.w * r.h;
const within = (a: Rect, b: Rect) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

/** True when every cell of `t` is covered by whole tiles that lie inside `t` (so a swap replaces them one for one). */
function exactlyCovered(others: Item[], t: Rect): boolean {
  return others.length > 0 && others.every((o) => within(rectOf(o), t)) && others.reduce((n, o) => n + area(rectOf(o)), 0) === area(t);
}

/** Valid when every tile is inside the grid and none overlap. */
function validItems(page: Page, items: Item[]): boolean {
  const rs = items.map(rectOf);
  return rs.every((r, i) => inside(r, page) && rs.every((o, j) => i === j || !overlaps(r, o)));
}

/**
 * Swap: the dragged tile takes (x, y); the tiles that were there move into the dragged tile's old rectangle, keeping their
 * relative offsets when that fits, otherwise packed inside it. Null when the result would overlap or leave the grid.
 */
export function swapTiles(page: Page, id: string, x: number, y: number): { page: Page; swapped: Item[] } | null {
  const d = page.items.find((i) => i.id === id);
  if (!d) return null;
  const from = rectOf(d);
  const to: Rect = { x, y, w: from.w, h: from.h };
  if (!inside(to, page)) return null;
  const others = itemsIn(page, to, id);
  if (!others.length) return null;
  const rest = page.items.filter((i) => i.id !== id && !others.includes(i));
  const moved = (list: Item[]) => ({ ...page, items: [...rest, ...list, { ...d, x, y }] });
  // 1) same relative offsets
  const kept = others.map((o) => ({ ...o, x: from.x + (o.x ?? 0) - x, y: from.y + (o.y ?? 0) - y }));
  if (validItems(page, [...rest, ...kept, { ...d, x, y }]) && kept.every((k) => within(rectOf(k), from))) {
    return { page: { ...page, items: page.items.map((i) => kept.find((k) => k.id === i.id) ?? (i.id === id ? { ...d, x, y } : i)) }, swapped: others };
  }
  // 2) pack them row by row inside the old rectangle
  let cur: Page = { id: page.id, name: page.name, columns: from.w, rows: from.h, items: [] };
  const sorted = others.slice().sort((a, b) => (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0));
  for (const o of sorted) {
    const r = rectOf(o);
    const cell = findFree(cur, r.w, r.h);
    if (!cell) return null;
    cur = { ...cur, items: [...cur.items, { ...o, ...cell }] };
  }
  const packed = cur.items.map((o) => ({ ...o, x: from.x + (o.x ?? 0), y: from.y + (o.y ?? 0) }));
  if (!validItems(page, [...rest, ...packed, { ...d, x, y }])) return null;
  const out = moved(packed);
  return { page: { ...out, items: page.items.map((i) => out.items.find((n) => n.id === i.id)!) }, swapped: others };
}

/** What the tile would swap with if dropped at (x, y), or null when a plain move (or nothing) happens. Used for the drop preview. */
export function swapPreview(page: Page, id: string, x: number, y: number): Item[] | null {
  const d = page.items.find((i) => i.id === id);
  if (!d) return null;
  const to: Rect = { x, y, w: d.w ?? 1, h: d.h ?? 1 };
  const others = itemsIn(page, to, id);
  const r = swapTiles(page, id, x, y);
  if (!r) return null;
  if (exactlyCovered(others, to)) return r.swapped;
  return pageMove(page, id, x, y).ok ? null : r.swapped;
}

export type MoveResult = { ok: true; page: Page; swapped?: Item[] } | { ok: false; error: string };

/**
 * Moves a tile to (x, y). Tiles in the way are swapped into its old spot when they exactly fill the target, otherwise
 * pushed to the nearest free spots; when pushing fails (full page) a swap is tried before refusing.
 */
export function moveTile(page: Page, id: string, x: number, y: number): MoveResult {
  const d = page.items.find((i) => i.id === id);
  if (!d) return { ok: false, error: t("Tile to move not found") };
  const to: Rect = { x, y, w: d.w ?? 1, h: d.h ?? 1 };
  const others = itemsIn(page, to, id);
  if (exactlyCovered(others, to)) {
    const sw = swapTiles(page, id, x, y);
    if (sw) return { ok: true, ...sw };
  }
  const r = pageMove(page, id, x, y);
  if (r.ok) return { ok: true, page: replace(page, r.items) };
  const sw = swapTiles(page, id, x, y);
  if (sw) return { ok: true, ...sw };
  return { ok: false, error: reflowError(r.reason) };
}

/** Display name of a tile for messages. */
export const tileName = (it: Item): string => (it.kind === "button" ? it.label || it.id : t(WIDGET_LABEL[it.widget] ?? it.widget));

export type PageMoveResult = { ok: true; layout: Layout; swapped?: Item } | { ok: false; error: string; full?: boolean };

/**
 * Moves a tile to another page, at its first free spot. When that page has no room and `swapWith` names one of its tiles,
 * the two tiles trade pages (the other lands where this one was, or at the first free spot there when sizes differ).
 */
export function moveToPage(layout: Layout, fromId: string, itemId: string, toId: string, swapWith?: string): PageMoveResult {
  const src = layout.pages.find((p) => p.id === fromId);
  const dst = layout.pages.find((p) => p.id === toId);
  const it = src?.items.find((i) => i.id === itemId);
  if (!src || !dst || !it || src === dst) return { ok: false, error: t("Tile to move not found") };
  const fresh = (x: Item, on: Page, ignore?: string): Item => {
    const taken = new Set(on.items.filter((i) => i.id !== ignore).map((i) => i.id));
    return taken.has(x.id) ? { ...x, id: randomId(x.kind === "widget" ? "w" : "b", taken) } : x;
  };
  const w = it.w ?? 1, h = it.h ?? 1;
  const put = (page: Page, item: Item, at: { x: number; y: number }): Page => ({ ...page, items: [...page.items, { ...fresh(item, page), x: at.x, y: at.y }] });
  const pages = (a: Page, b: Page) => layout.pages.map((p) => (p === src ? a : p === dst ? b : p));
  if (!swapWith) {
    const at = findFree(dst, w, h);
    if (!at) return { ok: false, full: true, error: t("That screen is full. Pick a tile to swap with.") };
    const srcNext = { ...src, items: src.items.filter((i) => i !== it) };
    return { ok: true, layout: { ...layout, pages: pages(srcNext, put(dst, it, at)) } };
  }
  const other = dst.items.find((i) => i.id === swapWith);
  if (!other) return { ok: false, error: t("Tile to move not found") };
  const dstBase = { ...dst, items: dst.items.filter((i) => i !== other) };
  const srcBase = { ...src, items: src.items.filter((i) => i !== it) };
  const o = rectOf(other);
  const atDst = itemsIn(dstBase, { x: o.x, y: o.y, w, h }).length === 0 && o.x + w <= dst.columns && o.y + h <= dst.rows ? { x: o.x, y: o.y } : findFree(dstBase, w, h);
  if (!atDst) return { ok: false, error: t("The tile does not fit on that screen, even after the swap.") };
  const ow = o.w, oh = o.h, f = rectOf(it);
  const atSrc = itemsIn(srcBase, { x: f.x, y: f.y, w: ow, h: oh }).length === 0 && f.x + ow <= src.columns && f.y + oh <= src.rows ? { x: f.x, y: f.y } : findFree(srcBase, ow, oh);
  if (!atSrc) return { ok: false, error: t("\"{name}\" does not fit back on this screen, so the swap was refused.", { name: tileName(other) }) };
  return { ok: true, swapped: other, layout: { ...layout, pages: pages(put(srcBase, other, atSrc), put(dstBase, it, atDst)) } };
}

/** Resizes a tile (and optionally moves its top-left corner); neighbours are pushed away, or the change is refused. */
export function resizeTile(page: Page, id: string, w: number, h: number, x?: number, y?: number): GridResult {
  if (!page.items.some((i) => i.id === id)) return { ok: false, error: t("Tile not found") };
  const r = pageResize(page, id, w, h, x, y);
  return r.ok ? { ok: true, page: replace(page, r.items) } : { ok: false, error: reflowError(r.reason) };
}

export function resizeGrid(page: Page, columns: number, rows: number): GridResult {
  const next = { ...page, columns, rows };
  const out = page.items.filter((i) => !inside(rectOf(i), next));
  if (out.length) {
    const names = out.slice(0, 3).map((i) => (i.kind === "button" ? i.label || i.id : i.widget)).join(", ");
    return { ok: false, error: t("Cannot shrink the grid: tiles that would fall outside it: {count} ({names}). Move or delete them first, or use \"Auto arrange\".", { count: out.length, names: `${names}${out.length > 3 ? ", …" : ""}` }) };
  }
  return { ok: true, page: next };
}

/** Packs every tile into the new grid, row by row in current reading order; fails when they do not all fit. */
export function repack(page: Page, columns: number, rows: number): GridResult {
  const sorted = page.items.slice().sort((a, b) => (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0));
  let cur: Page = { ...page, columns, rows, items: [] };
  for (const it of sorted) {
    const r = rectOf(it);
    const w = Math.min(r.w, columns);
    const h = Math.min(r.h, rows);
    const cell = findFree(cur, w, h);
    if (!cell) return { ok: false, error: t("Not enough room for all tiles in this grid") };
    cur = { ...cur, items: [...cur.items, { ...it, ...cell, w, h }] };
  }
  return { ok: true, page: cur };
}

/** Auto-places items lacking x/y and fills in rows (for hand-edited JSON). The agent still validates on save. */
export function normalizeLayout(l: Layout): Layout {
  return {
    ...l,
    pages: l.pages.map((p) => {
      let cur: Page = { ...p, rows: p.rows ?? 1, items: [] };
      let rows = p.rows;
      const placed: Item[] = [];
      for (const it of p.items) {
        if (it.x !== undefined && it.y !== undefined) {
          placed.push(it);
          continue;
        }
        cur = { ...cur, rows: rows ?? MAX_ROWS, items: placed };
        const cell = findFree(cur, it.w ?? 1, it.h ?? 1);
        placed.push(cell ? { ...it, ...cell } : { ...it, x: 0, y: 0 });
      }
      if (rows === undefined) rows = Math.max(1, ...placed.map((i) => (i.y ?? 0) + (i.h ?? 1)));
      return { ...p, rows, items: placed };
    }),
  };
}

/** Minimal shape check so the editor never crashes on odd JSON. The agent does the real validation on save. */
export function shapeError(x: unknown): string | null {
  const l = x as Layout | null;
  if (!l || typeof l !== "object" || !Array.isArray(l.pages)) return t("layout.pages must be an array");
  if (l.pages.length === 0) return t("The layout needs at least one screen");
  for (const [i, p] of l.pages.entries()) {
    if (!p || typeof p !== "object") return t("pages[{i}] must be an object", { i });
    if (typeof p.id !== "string") return t("pages[{i}].id must be a string", { i });
    if (!Number.isInteger(p.columns) || p.columns < 1 || p.columns > MAX_COLUMNS) return t("pages[{i}].columns must be an integer from 1 to {max}", { i, max: MAX_COLUMNS });
    if (p.rows !== undefined && (!Number.isInteger(p.rows) || p.rows < 1 || p.rows > MAX_ROWS)) return t("pages[{i}].rows must be an integer from 1 to {max}", { i, max: MAX_ROWS });
    if (!Array.isArray(p.items)) return t("pages[{i}].items must be an array", { i });
    for (const [j, it] of p.items.entries()) {
      if (!it || typeof it !== "object" || typeof it.id !== "string" || (it.kind !== "button" && it.kind !== "widget")) {
        return t("pages[{i}].items[{j}] needs id and kind (\"button\" or \"widget\")", { i, j });
      }
    }
  }
  return null;
}

export function itemTitle(it: Item): string {
  if (it.kind === "widget") return t("Widget: {name}", { name: t(WIDGET_LABEL[it.widget] ?? it.widget) });
  return `${it.icon ? it.icon + " " : ""}${it.label || t("(unnamed)")}`;
}

export const PROVIDER_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode", grok: "Grok" };

export const WIDGET_HINT: Record<WidgetKind, string> = {
  clock: "Time and date", nowplaying: "Current track", cpu: "CPU usage (click to see processes)", gpu: "Graphics card load and memory (no data on Linux)", memory: "Memory in use",
  uptime: "How long this computer has been running", load: "System load", network: "Network speed", quota: "Claude / Codex / Antigravity quota", sessions: "Running AI sessions", entity: "Home Assistant device", weather: "Weather", value: "Value pushed from outside (webhook)", notifications: "Recent notifications", plugin: "Tile from a plugin", onair: "Red while you are live, recording or in a call",
};

export const WIDGET_LABEL: Record<string, string> = {
  clock: "Clock", cpu: "CPU", gpu: "GPU", memory: "Memory", uptime: "Uptime", load: "System load", network: "Network", nowplaying: "Now playing", quota: "AI quota", sessions: "AI sessions", entity: "Home (Home Assistant)", weather: "Weather", value: "Pushed value", notifications: "Notifications", plugin: "Plugin tile", onair: "On Air",
};

export const ACTION_LABEL: Record<ActionType, string> = {
  open: "Open (URL, file, app)",
  hotkey: "Hotkey",
  type: "Type text",
  shell: "Shell command",
  media: "Play music",
  volume: "Volume",
  page: "Switch screen",
  sound: "Play sound",
  hass: "Home Assistant",
  macro: "Multi-step macro",
  plugin: "Plugin action",
  "sound-stop": "Stop all sounds",
  lock: "Lock computer",
  wol: "Wake computer (WOL)",
  screenshot: "Take a screenshot",
  onair: "On Air light",
  mic: "Computer microphone",
  camera: "Meeting camera",
};

export const MEDIA_LABEL: Record<string, string> = { playpause: "Play / Pause", next: "Next track", previous: "Previous track" };
export const VOLUME_LABEL: Record<string, string> = { up: "Increase", down: "Decrease", mute: "Mute" };

export const ACTION_ICON: Record<ActionType, string> = {
  open: "external-link", hotkey: "keyboard", type: "type", shell: "square-terminal",
  media: "play", volume: "volume-2", page: "layout-grid", sound: "music", "sound-stop": "player-stop", lock: "lock", wol: "power", screenshot: "camera", hass: "home", macro: "bolt", plugin: "sparkles", onair: "radio", mic: "mic", camera: "video",
};

export const ACTION_SHORT: Record<ActionType, string> = {
  open: "Open", hotkey: "Hotkey", type: "Type", shell: "Command", media: "Music", volume: "Volume", page: "Screen", sound: "Sound", "sound-stop": "Stop sound", lock: "Lock", wol: "Wake", screenshot: "Screenshot", hass: "Home", macro: "Macro", plugin: "Plugin", onair: "On Air", mic: "Mic", camera: "Camera",
};

/** Modes of the screenshot action (English keys). */
export const SCREENSHOT_LABEL: Record<string, string> = { region: "Region", screen: "Whole screen", window: "One window" };

/** Mode words of the On Air and mic actions (English keys). */
export const MODE_LABEL: Record<string, string> = {
  toggle: "Toggle", mute: "Mute", unmute: "Unmute", on: "On", off: "Off",
};
/** One-line summary of what a button does, for the item list. */
export function actionSummary(a: Action | undefined): string {
  if (!a) return t("No action");
  switch (a.type) {
    case "open": return t("Open {target}", { target: a.target || "…" });
    case "hotkey": return t("Hotkey {keys}", { keys: a.keys ? hotkeyText(a.keys) : "…" });
    case "type": return t("Type \"{text}\"", { text: a.text.length > 24 ? a.text.slice(0, 24) + "…" : a.text });
    case "shell": return t("Command: {command}", { command: a.command || "…" });
    case "media": return t(MEDIA_LABEL[a.command] ?? a.command);
    case "volume": return t("Volume: {mode}", { mode: t(VOLUME_LABEL[a.command] ?? a.command).toLowerCase() });
    case "page": return t("Go to screen {page}", { page: a.page || "…" });
    case "sound": return a.sound ? t("Play sound") : t("Play sound (no clip selected)");
    case "sound-stop": return t("Stop all sounds");
    case "lock": return t("Lock computer");
    case "wol": return t("Wake {mac}", { mac: a.mac || "…" });
    case "screenshot": return t("Screenshot: {mode}", { mode: t(SCREENSHOT_LABEL[a.mode ?? "region"] ?? "Region").toLowerCase() });
    case "macro": return t("Macro steps: {n}", { n: a.steps.length });
    case "plugin": return t("Plugin: {name}", { name: a.action || "…" });
    case "onair": return t("On Air: {mode}", { mode: t(MODE_LABEL[a.mode ?? "toggle"] ?? "toggle") });
    case "mic": return t("Computer mic: {mode}", { mode: t(MODE_LABEL[a.mode ?? "toggle"] ?? "toggle") });
    case "camera": return t("Camera of the meeting app");
    case "hass": return a.service ? t("Home Assistant: {service}", { service: `${a.service}${a.entityId ? ` → ${a.entityId}` : ""}` }) : t("Home Assistant (no service selected)");
  }
}

/**
 * Builds the layout's canonical "cmd+shift+4" from a keydown event; undefined while only modifiers are held.
 * On Windows the agent presses Ctrl for cmd, so Ctrl (and the Windows key) are recorded as "cmd": the layout stays portable.
 */
export function hotkeyFromEvent(e: KeyboardEvent, platform: Platform = getPlatform()): string | undefined {
  const NAMED: Record<string, string> = {
    Enter: "return", Tab: "tab", " ": "space", Backspace: "delete", Delete: "forwarddelete", Escape: "escape",
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
  };
  // The numeric keypad is its own key (Numpad0 is not the 0 above the letters): a shortcut the person set up there has to be
  // recorded as that key, or the button presses Ctrl+0 and the app listening for Ctrl+Numpad 0 never fires.
  const NUMPAD: Record<string, string> = {
    Numpad0: "num0", Numpad1: "num1", Numpad2: "num2", Numpad3: "num3", Numpad4: "num4",
    Numpad5: "num5", Numpad6: "num6", Numpad7: "num7", Numpad8: "num8", Numpad9: "num9",
    NumpadAdd: "numadd", NumpadSubtract: "numsubtract", NumpadMultiply: "nummultiply", NumpadDivide: "numdivide",
    NumpadDecimal: "numdecimal", NumpadEnter: "numenter", NumpadEqual: "numequal",
  };
  let key: string | undefined = NAMED[e.key];
  if (!key) key = NUMPAD[e.code];
  if (!key && /^F([1-9]|1[0-2])$/.test(e.key)) key = e.key.toLowerCase();
  if (!key && /^Key[A-Z]$/.test(e.code)) key = e.code.slice(3).toLowerCase();
  if (!key && /^Digit\d$/.test(e.code)) key = e.code.slice(5);
  if (!key && e.key.length === 1) key = e.key.toLowerCase();
  if (!key) return undefined;
  const win = platform === "win32";
  const mods = [(win ? e.ctrlKey || e.metaKey : e.metaKey) && "cmd", !win && e.ctrlKey && "ctrl", e.altKey && "alt", e.shiftKey && "shift"].filter(Boolean) as string[];
  return [...mods, key].join("+");
}
