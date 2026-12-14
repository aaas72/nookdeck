/** Hotkey strings ("cmd+shift+4", "ctrl+alt+t", "f5", "return"): parsed once, mapped per OS. */

export interface ParsedHotkey {
  mods: Array<"cmd" | "ctrl" | "alt" | "shift">;
  key: string; // lower-case key name or single character
}

const MOD_ALIASES: Record<string, ParsedHotkey["mods"][number]> = {
  cmd: "cmd", command: "cmd", meta: "cmd", win: "cmd", super: "cmd",
  ctrl: "ctrl", control: "ctrl",
  alt: "alt", option: "alt", opt: "alt",
  shift: "shift",
};

const KEY_ALIASES: Record<string, string> = {
  enter: "return", esc: "escape", backspace: "delete", del: "forwarddelete",
  spacebar: "space", plus: "+", pgup: "pageup", pgdn: "pagedown", pgdown: "pagedown",
};

const NAMED_KEYS = new Set([
  "return", "tab", "space", "delete", "forwarddelete", "escape",
  "up", "down", "left", "right", "home", "end", "pageup", "pagedown",
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
  // the numeric keypad: a shortcut the person set up there (Ctrl+Numpad 0) must press that key, not the row above the letters
  ...Array.from({ length: 10 }, (_, i) => `num${i}`),
  "numadd", "numsubtract", "nummultiply", "numdivide", "numdecimal", "numenter", "numequal", "numclear",
]);

/** The keypad keys, spelled "num0"…; "numpad0", "kp0", "keypad plus" and friends mean the same key. */
const NUMPAD_SUFFIX: Record<string, string> = {
  add: "numadd", plus: "numadd", subtract: "numsubtract", minus: "numsubtract", multiply: "nummultiply", asterisk: "nummultiply", star: "nummultiply",
  divide: "numdivide", slash: "numdivide", decimal: "numdecimal", dot: "numdecimal", point: "numdecimal",
  enter: "numenter", equal: "numequal", equals: "numequal", clear: "numclear",
};

function numpadName(part: string): string | undefined {
  const m = /^(?:numpad|keypad|kp|num)(\d|add|plus|subtract|minus|multiply|asterisk|star|divide|slash|decimal|dot|point|enter|equal|equals|clear)$/.exec(part);
  if (!m) return undefined;
  const s = m[1]!;
  return /^\d$/.test(s) ? `num${s}` : NUMPAD_SUFFIX[s];
}

export function parseHotkey(keys: string): ParsedHotkey {
  const raw = keys.trim().toLowerCase();
  if (!raw) throw new Error("hotkey is empty");
  // "cmd++" means cmd and the plus key
  const parts = raw.endsWith("+") ? [...raw.slice(0, -1).split("+").filter(Boolean), "+"] : raw.split("+").map((p) => p.trim());
  if (parts.some((p) => !p)) throw new Error(`invalid hotkey "${keys}"`);
  const mods: ParsedHotkey["mods"] = [];
  let key: string | undefined;
  for (const part of parts) {
    const mod = MOD_ALIASES[part];
    if (mod) {
      if (!mods.includes(mod)) mods.push(mod);
      continue;
    }
    if (key !== undefined) throw new Error(`hotkey "${keys}" has more than one non-modifier key`);
    key = KEY_ALIASES[part] ?? numpadName(part) ?? part;
  }
  if (key === undefined) throw new Error(`hotkey "${keys}" has no key`);
  if (!NAMED_KEYS.has(key) && [...key].length !== 1) throw new Error(`unknown key "${key}" in hotkey "${keys}"`);
  return { mods, key };
}
