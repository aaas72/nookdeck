import { describe, expect, test } from "bun:test";
import { buildMagicPacket, isValidIpv4, normalizeMac, sendWol } from "../src/wol";
import { validateLayout } from "../src/config";
import { validateRules } from "../src/automation";
import { RuleEngine, matchesFrontApp } from "../src/rules";
import { buildCommand } from "../src/actions";
import { createAmdGpuReader, createIntelGpuReader, createLinuxDrmGpuReader, formatAmdGpuName, type DrmFs } from "../src/platform/linux-gpu";

function fakeDrmFs(files: Record<string, string>): DrmFs {
  return {
    async readdir(dir) {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const children = new Set<string>();
      for (const p of Object.keys(files)) {
        if (!p.startsWith(prefix)) continue;
        const child = p.slice(prefix.length).split("/")[0];
        if (child) children.add(child);
      }
      if (!children.size) throw new Error(`ENOENT: ${dir}`);
      return [...children];
    },
    async readText(path) {
      if (!(path in files)) throw new Error(`ENOENT: ${path}`);
      return files[path]!;
    },
  };
}

describe("Wake-on-LAN", () => {
  test("normalizeMac and isValidIpv4 validate and normalize inputs", () => {
    expect(normalizeMac("aa:bb:cc:dd:ee:ff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac("01-23-45-67-89-ab")).toBe("01:23:45:67:89:AB");
    expect(normalizeMac("0123.4567.89ab")).toBe("01:23:45:67:89:AB");
    expect(normalizeMac("0123456789ab")).toBe("01:23:45:67:89:AB");
    expect(normalizeMac("not-a-mac")).toBeNull();
    expect(normalizeMac("AA:BB:CC:DD:EE")).toBeNull();
    expect(normalizeMac("GG:BB:CC:DD:EE:FF")).toBeNull();

    expect(isValidIpv4("255.255.255.255")).toBe(true);
    expect(isValidIpv4("192.168.1.255")).toBe(true);
    expect(isValidIpv4("256.0.0.1")).toBe(false);
    expect(isValidIpv4("192.168.1")).toBe(false);
  });

  test("buildMagicPacket builds the exact 102-byte payload and sendWol delivers it", async () => {
    const pkt = buildMagicPacket("11:22:33:44:55:66");
    expect(pkt.length).toBe(102);
    expect([...pkt.slice(0, 6)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    for (let i = 0; i < 16; i++) {
      expect([...pkt.slice(6 + i * 6, 12 + i * 6)]).toEqual([0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
    }

    let sent: { len: number; port: number; address: string } | undefined;
    await sendWol("aa-bb-cc-dd-ee-ff", {
      address: "192.168.1.255",
      port: 7,
      send: async (p, port, address) => { sent = { len: p.length, port, address }; },
    });
    expect(sent).toEqual({ len: 102, port: 7, address: "192.168.1.255" });
  });

  test("validateLayout accepts valid wol actions and rejects bad MAC or broadcast", () => {
    const ok = validateLayout({
      cols: 4, rows: 3,
      pages: [{ id: "main", name: "Main", items: [{ id: "w1", kind: "button", label: "Wake PC", action: { type: "wol", mac: "aa-bb-cc-dd-ee-ff", broadcast: "192.168.1.255", port: 9 } }] }],
    });
    expect(ok.pages[0]!.items[0]!.action).toEqual({ type: "wol", mac: "AA:BB:CC:DD:EE:FF", broadcast: "192.168.1.255", port: 9 });
    expect(() => buildCommand(ok.pages[0]!.items[0]!.action!, "linux")).toThrow("Wake-on-LAN");

    expect(() => validateLayout({
      cols: 4, rows: 3,
      pages: [{ id: "main", name: "Main", items: [{ id: "w1", kind: "button", label: "Bad", action: { type: "wol", mac: "bad" } }] }],
    })).toThrow(/MAC/);
    expect(() => validateLayout({
      cols: 4, rows: 3,
      pages: [{ id: "main", name: "Main", items: [{ id: "w1", kind: "button", label: "Bad", action: { type: "wol", mac: "AA:BB:CC:DD:EE:FF", broadcast: "999.1.1.1" } }] }],
    })).toThrow(/IPv4/);
  });
});

describe("front-app auto-switch rules", () => {
  test("matchesFrontApp matches id or name case-insensitively", () => {
    expect(matchesFrontApp("com.microsoft.VSCode", { id: "com.microsoft.VSCode", name: "Code" })).toBe(true);
    expect(matchesFrontApp("vscode", { id: "com.microsoft.VSCode", name: "Code" })).toBe(true);
    expect(matchesFrontApp("OBS", { id: "com.obsproject.obs-studio", name: "OBS Studio" })).toBe(true);
    expect(matchesFrontApp("Safari", { id: "com.microsoft.VSCode", name: "Code" })).toBe(false);
    expect(matchesFrontApp("Code", null)).toBe(false);
  });

  test("front-app rule switches immediately without 60s cooldown and reverts on app exit", () => {
    const validated = validateRules([{
      id: "r-dev",
      name: "VS Code",
      enabled: true,
      when: { kind: "front-app", app: "VSCode" },
      then: [{ kind: "goto-page", pageId: "dev", countdown: 0 }],
      revert: true,
    }], new Set(["main", "dev"]))!;
    expect(validated[0]!.when).toEqual({ kind: "front-app", app: "VSCode" });

    let t = 1000;
    const events: string[] = [];
    const engine = new RuleEngine({
      rules: () => validated,
      now: () => t,
      actions: {
        gotoPage: (p) => events.push(`goto:${p}`),
        gotoRevert: (id) => events.push(`revert:${id}`),
        notify: () => {},
        themeMode: () => {},
        runItem: () => {},
      },
    });

    engine.setFrontApp({ id: "com.microsoft.VSCode", name: "Code" });
    t += 5_000;
    engine.setFrontApp({ id: "com.google.Chrome", name: "Chrome" });
    t += 5_000;
    // Switching back within 10 s still fires immediately (no 60 s cooldown on front-app)
    engine.setFrontApp({ id: "com.microsoft.VSCode", name: "Code" });
    expect(events).toEqual(["goto:dev", "revert:r-dev", "goto:dev"]);
  });
});

describe("Linux AMD GPU and Intel RC6p/RC6pp polish", () => {
  test("AMD GPU reader reads gpu_busy_percent, VRAM, hwmon temp and pci.ids name", async () => {
    expect(formatAmdGpuName("Navi 31 [Radeon RX 7900 XTX]")).toBe("AMD Radeon RX 7900 XTX");
    expect(formatAmdGpuName("AMD Radeon Graphics")).toBe("AMD Radeon Graphics");
    expect(formatAmdGpuName(undefined)).toBe("AMD GPU");

    const read = createAmdGpuReader({
      fs: fakeDrmFs({
        "/sys/class/drm/card0/device/vendor": "0x1002\n",
        "/sys/class/drm/card0/device/uevent": "PCI_ID=1002:744C\n",
        "/sys/class/drm/card0/device/gpu_busy_percent": "63\n",
        "/sys/class/drm/card0/device/mem_info_vram_used": "4294967296\n",
        "/sys/class/drm/card0/device/mem_info_vram_total": "25769803776\n",
        "/sys/class/drm/card0/device/hwmon/hwmon3/temp1_input": "58400\n",
        "/usr/share/misc/pci.ids": "1002  Advanced Micro Devices, Inc.\n\t744c  Navi 31 [Radeon RX 7900 XTX]\n",
      }),
    });
    expect(await read()).toEqual({
      util: 63,
      name: "AMD Radeon RX 7900 XTX",
      memUsed: 4294967296,
      memTotal: 25769803776,
      temp: 58,
    });
  });

  test("combined DRM reader picks busiest across AMD and Intel", async () => {
    let t = 0;
    const files: Record<string, string> = {
      "/sys/class/drm/card0/device/vendor": "0x8086",
      "/sys/class/drm/card0/power/rc6_residency_ms": "1000",
      "/sys/class/drm/card1/device/vendor": "0x1002",
      "/sys/class/drm/card1/device/gpu_busy_percent": "72",
    };
    const read = createLinuxDrmGpuReader({
      fs: fakeDrmFs(files),
      pciIdsPaths: [],
      now: () => t,
      sleep: async (ms) => { t += ms; files["/sys/class/drm/card0/power/rc6_residency_ms"] = "1080"; }, // Intel 20%
      sampleMs: 100,
    });
    expect(await read()).toEqual({ util: 72, name: "AMD GPU" });
  });

  test("Intel i915 sums rc6 + rc6p + rc6pp and does not fall back to power/ when gt/* all have rc6_enable=0", async () => {
    let t = 0;
    const files: Record<string, string> = {
      "/sys/class/drm/card0/device/vendor": "0x8086",
      "/sys/class/drm/card0/power/rc6_residency_ms": "100",
      "/sys/class/drm/card0/power/rc6p_residency_ms": "500",
      "/sys/class/drm/card0/power/rc6pp_residency_ms": "50",
    };
    const read = createIntelGpuReader({
      fs: fakeDrmFs(files),
      pciIdsPaths: [],
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        // GPU stayed completely idle in RC6p (+100 ms in rc6p, 0 in rc6) -> should be 0% busy, not 100%
        files["/sys/class/drm/card0/power/rc6p_residency_ms"] = "600";
      },
      sampleMs: 100,
    });
    expect(await read()).toEqual({ util: 0, name: "Intel GPU" });

    // Multi-GT present with rc6_enable=0 must not fall through to legacy power/rc6_residency_ms without power/rc6_enable
    const disabled = createIntelGpuReader({
      fs: fakeDrmFs({
        "/sys/class/drm/card0/device/vendor": "0x8086",
        "/sys/class/drm/card0/gt/gt0/rc6_enable": "0",
        "/sys/class/drm/card0/gt/gt0/rc6_residency_ms": "0",
        "/sys/class/drm/card0/power/rc6_residency_ms": "0",
      }),
      sleep: async () => {},
    });
    expect(await disabled()).toBeUndefined();
  });
});
