/**
 * Filename charset support (OpenList's `encoding` option, which uses mahonia in Go).
 * Decoding uses the runtime's TextDecoder. Encoding non-UTF-8 charsets has no Web API, so the
 * reverse table is derived lazily from TextDecoder for single- and double-byte charsets
 * (GBK, Big5, Shift_JIS, EUC-KR, Windows-125x…).
 */
import { DriverError } from "@cf-pan/sdk";

export interface Charset {
  utf8: boolean;
  decode(b: Uint8Array): string;
  encode(s: string): Uint8Array;
}

const UTF8 = /^(|utf-?8|unicode-1-1-utf-8)$/i;

export function charset(label: string): Charset {
  const te = new TextEncoder();
  if (UTF8.test(label.trim())) {
    const td = new TextDecoder();
    return { utf8: true, decode: (b) => td.decode(b), encode: (s) => te.encode(s) };
  }
  let td: TextDecoder;
  try {
    td = new TextDecoder(label.trim());
  } catch {
    throw new DriverError("INVALID_CONFIG", `unsupported encoding "${label}"`);
  }
  let table: Map<string, number[]> | null = null;
  const build = () => {
    const m = new Map<string, number[]>();
    const one = new Uint8Array(1);
    for (let b = 0x80; b <= 0xff; b++) {
      one[0] = b;
      const c = td.decode(one);
      if (c.length === 1 && c !== "�") m.set(c, [b]);
    }
    const two = new Uint8Array(2);
    for (let a = 0x81; a <= 0xfe; a++) {
      two[0] = a;
      for (let b = 0x40; b <= 0xfe; b++) {
        two[1] = b;
        const c = td.decode(two);
        if ([...c].length === 1 && c !== "�" && !m.has(c)) m.set(c, [a, b]);
      }
    }
    return m;
  };
  return {
    utf8: false,
    decode: (b) => td.decode(b),
    encode(s) {
      const out: number[] = [];
      for (const ch of s) {
        const cp = ch.codePointAt(0)!;
        if (cp < 0x80) {
          out.push(cp);
          continue;
        }
        table ??= build();
        const bytes = table.get(ch);
        if (!bytes) throw new DriverError("NOT_SUPPORTED", `character "${ch}" cannot be encoded as ${label}`);
        out.push(...bytes);
      }
      return new Uint8Array(out);
    },
  };
}
