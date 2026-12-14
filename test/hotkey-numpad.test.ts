import { describe, expect, test } from "bun:test";
import { hotkeyFromEvent } from "../web/manage/src/lib/layout";
import { hotkeyLabels, hotkeyText } from "../web/manage/src/lib/platform";

// A shortcut the person set up on the numeric keypad (their PC shuts down on Ctrl+Numpad 0) must be recorded as that key: the
// recorder used to fall back to e.key, so Numpad0 became "0" and the button pressed Ctrl+0 (the digit row) and nothing happened.
const ev = (init: Partial<KeyboardEvent>): KeyboardEvent => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init }) as KeyboardEvent;

describe("recording a keypad shortcut", () => {
  test("Numpad0 under Ctrl is recorded as num0 and labelled as the keypad key on Windows", () => {
    const combo = hotkeyFromEvent(ev({ key: "0", code: "Numpad0", ctrlKey: true }), "win32");
    expect(combo).toBe("cmd+num0");
    expect(hotkeyLabels(combo!, "win32")).toEqual(["Ctrl", "Num 0"]);
    expect(hotkeyText(combo!, "win32")).toBe("Ctrl+Num 0");
  });
  test("the digit row still records as the digit", () => {
    expect(hotkeyFromEvent(ev({ key: "0", code: "Digit0", ctrlKey: true }), "win32")).toBe("cmd+0");
    expect(hotkeyText("cmd+0", "win32")).toBe("Ctrl+0");
  });
  test("every keypad key has a name on all three systems", () => {
    const codes: [string, string][] = [
      ["Numpad0", "num0"], ["Numpad1", "num1"], ["Numpad2", "num2"], ["Numpad3", "num3"], ["Numpad4", "num4"],
      ["Numpad5", "num5"], ["Numpad6", "num6"], ["Numpad7", "num7"], ["Numpad8", "num8"], ["Numpad9", "num9"],
      ["NumpadAdd", "numadd"], ["NumpadSubtract", "numsubtract"], ["NumpadMultiply", "nummultiply"], ["NumpadDivide", "numdivide"],
      ["NumpadDecimal", "numdecimal"], ["NumpadEqual", "numequal"],
    ];
    for (const [code, name] of codes) {
      expect(hotkeyFromEvent(ev({ key: "x", code }), "win32")).toBe(name);
      expect(hotkeyLabels(name, "win32")[0]).toStartWith("Num");
      expect(hotkeyLabels(name, "darwin")[0]).toStartWith("Num");
    }
    expect(hotkeyFromEvent(ev({ key: "Enter", code: "NumpadEnter" }), "win32")).toBe("return");
  });
  test("keys the recorder does not know are still ignored", () => {
    expect(hotkeyFromEvent(ev({ key: "Shift", code: "ShiftLeft", shiftKey: true }), "win32")).toBeUndefined();
  });
});
