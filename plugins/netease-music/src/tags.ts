/**
 * Minimal audio tag reader (title / artist / album) for ID3v2.2–2.4, ID3v1 and FLAC
 * Vorbis comments — the formats NetEase cloud upload accepts (mp3/flac).
 */
export interface Tags {
  title: string;
  artist: string;
  album: string;
}

// Workers' TextDecoder is only guaranteed to support UTF-8/UTF-16LE, so decode the rest by hand.
const latin1 = { decode: (b: Uint8Array) => String.fromCharCode(...b) };
const utf8 = new TextDecoder("utf-8");
const utf16le = new TextDecoder("utf-16le");
const utf16be = { decode: (b: Uint8Array) => utf16le.decode(b.slice(0, b.length & ~1).map((_, i, a) => a[i ^ 1])) };

function decodeText(b: Uint8Array): string {
  if (b.length === 0) return "";
  const body = b.subarray(1);
  let s: string;
  switch (b[0]) {
    case 1:
      s = body[0] === 0xfe && body[1] === 0xff ? utf16be.decode(body.subarray(2)) : utf16le.decode(body[0] === 0xff ? body.subarray(2) : body);
      break;
    case 2:
      s = utf16be.decode(body);
      break;
    case 3:
      s = utf8.decode(body);
      break;
    default:
      s = latin1.decode(body);
  }
  return s.replace(/\0[\s\S]*$/, "").trim();
}

const syncsafe = (b: Uint8Array, o: number) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

function id3v2(b: Uint8Array): Tags | null {
  if (b.length < 10 || latin1.decode(b.subarray(0, 3)) !== "ID3") return null;
  const ver = b[3];
  const end = Math.min(b.length, 10 + syncsafe(b, 6));
  let o = 10;
  if (b[5] & 0x40 && ver >= 3) o += ver === 4 ? syncsafe(b, o) : be32(b, o) + 4;
  const ids: Record<string, keyof Tags> = ver === 2 ? { TT2: "title", TP1: "artist", TAL: "album" } : { TIT2: "title", TPE1: "artist", TALB: "album" };
  const out: Tags = { title: "", artist: "", album: "" };
  const idLen = ver === 2 ? 3 : 4;
  const hdr = ver === 2 ? 6 : 10;
  while (o + hdr <= end) {
    const id = latin1.decode(b.subarray(o, o + idLen));
    if (!/^[A-Z0-9]+$/.test(id)) break;
    const size = ver === 2 ? (b[o + 3] << 16) | (b[o + 4] << 8) | b[o + 5] : ver === 4 ? syncsafe(b, o + 4) : be32(b, o + 4);
    const key = ids[id];
    if (key) out[key] = decodeText(b.subarray(o + hdr, Math.min(end, o + hdr + size)));
    o += hdr + size;
  }
  return out;
}

function id3v1(b: Uint8Array): Tags | null {
  if (b.length < 128) return null;
  const t = b.subarray(b.length - 128);
  if (latin1.decode(t.subarray(0, 3)) !== "TAG") return null;
  const f = (s: number) => latin1.decode(t.subarray(s, s + 30)).replace(/\0[\s\S]*$/, "").trim();
  return { title: f(3), artist: f(33), album: f(63) };
}

function flac(b: Uint8Array): Tags | null {
  if (b.length < 4 || latin1.decode(b.subarray(0, 4)) !== "fLaC") return null;
  let o = 4;
  for (;;) {
    if (o + 4 > b.length) return null;
    const last = b[o] & 0x80;
    const type = b[o] & 0x7f;
    const len = (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
    o += 4;
    if (type === 4) {
      const out: Tags = { title: "", artist: "", album: "" };
      let p = o + 4 + le32(b, o);
      const n = le32(b, p);
      p += 4;
      for (let i = 0; i < n && p + 4 <= o + len; i++) {
        const l = le32(b, p);
        const [k, ...v] = utf8.decode(b.subarray(p + 4, p + 4 + l)).split("=");
        const key = k.toLowerCase();
        if ((key === "title" || key === "artist" || key === "album") && !out[key]) out[key] = v.join("=");
        p += 4 + l;
      }
      return out;
    }
    if (last) return null;
    o += len;
  }
}

/** Returns null when no supported tag is found. */
export function readTags(b: Uint8Array): Tags | null {
  try {
    return id3v2(b) ?? flac(b) ?? id3v1(b);
  } catch {
    return null;
  }
}
