/**
 * Minimal CIDv1 builder (equivalent of go-cid `Prefix{Version: 1, MhLength: -1}.Sum(data)`),
 * rendered as the default base32 multibase string ("b" + lowercase RFC 4648, no padding).
 */
import { DriverError } from "@cf-pan/sdk";

/** multihash code → WebCrypto digest algorithm. */
const MH: Record<number, "SHA-1" | "SHA-256" | "SHA-512"> = {
  0x11: "SHA-1",
  0x12: "SHA-256",
  0x13: "SHA-512",
};

function varint(n: number): number[] {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export async function cidV1(data: Uint8Array<ArrayBuffer>, codec: number, mhType: number): Promise<string> {
  const algo = MH[mhType];
  if (!algo) throw new DriverError("NOT_SUPPORTED", `unsupported block hash type 0x${mhType.toString(16)}`);
  const digest = new Uint8Array(await crypto.subtle.digest(algo, data));
  const head = [...varint(1), ...varint(codec), ...varint(mhType), ...varint(digest.length)];
  const all = new Uint8Array(head.length + digest.length);
  all.set(head);
  all.set(digest, head.length);
  return "b" + base32(all);
}
