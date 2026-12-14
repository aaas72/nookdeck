import { createSocket } from "node:dgram";

export const WOL_DEFAULT_ADDRESS = "255.255.255.255";
export const WOL_DEFAULT_PORT = 9;

/** Normalizes a MAC address (AA:BB:CC:DD:EE:FF, AA-BB-..., AABB.CCDD.EEFF, or 12 hex digits) to uppercase colon form, or null. */
export function normalizeMac(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  let hex: string | null = null;
  if (/^[0-9a-f]{2}([:\-][0-9a-f]{2}){5}$/i.test(s)) hex = s.replace(/[:\-]/g, "");
  else if (/^[0-9a-f]{4}(\.[0-9a-f]{4}){2}$/i.test(s)) hex = s.replace(/\./g, "");
  else if (/^[0-9a-f]{12}$/i.test(s)) hex = s;
  if (!hex) return null;
  const upper = hex.toUpperCase();
  return upper.match(/.{2}/g)!.join(":");
}

/** True when `raw` is a valid IPv4 address (e.g. 255.255.255.255 or 192.168.1.255). */
export function isValidIpv4(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const parts = raw.trim().split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

/** Builds the 102-byte Wake-on-LAN magic packet (6x 0xFF + 16x MAC bytes). */
export function buildMagicPacket(mac: string): Uint8Array {
  const norm = normalizeMac(mac);
  if (!norm) throw new Error(`invalid MAC address: "${mac}"`);
  const bytes = norm.split(":").map((h) => parseInt(h, 16));
  const pkt = new Uint8Array(6 + 16 * 6);
  pkt.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) pkt.set(bytes, 6 + i * 6);
  return pkt;
}

export interface WolOptions {
  address?: string;
  port?: number;
  /** Override UDP delivery (tests never send real packets on the network). */
  send?: (packet: Uint8Array, port: number, address: string) => Promise<void>;
}

/** Sends a Wake-on-LAN UDP broadcast magic packet to wake a sleeping/powered-off computer on the LAN. */
export async function sendWol(mac: string, opts: WolOptions = {}): Promise<void> {
  const packet = buildMagicPacket(mac);
  const address = (opts.address ?? WOL_DEFAULT_ADDRESS).trim() || WOL_DEFAULT_ADDRESS;
  if (!isValidIpv4(address)) throw new Error(`invalid broadcast IPv4 address: "${address}"`);
  const port = opts.port ?? WOL_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid WOL port: ${port}`);
  if (opts.send) return opts.send(packet, port, address);

  await new Promise<void>((resolve, reject) => {
    const sock = createSocket("udp4");
    const done = (err?: Error | null) => {
      try { sock.close(); } catch { /* already closed */ }
      if (err) reject(err);
      else resolve();
    };
    sock.once("error", done);
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
        sock.send(packet, port, address, (err) => done(err));
      } catch (err: any) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}
